import * as os from 'node:os';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AuthEngine } from '../src/auth.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import type { ThreemaRuntime } from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

interface MinimalBrowser {
    newPage(options?: { viewport?: { width: number; height: number } }): Promise<MinimalPage>;
    close(): Promise<void>;
}

interface MinimalPage {
    addInitScript(script: string): Promise<void>;
    setViewportSize(size: { width: number; height: number }): Promise<void>;
    goto(url: string, options?: { waitUntil?: string }): Promise<unknown>;
    waitForSelector(selector: string, options?: { state?: string; timeout?: number }): Promise<unknown>;
    fill(selector: string, value: string): Promise<void>;
    click(selector: string): Promise<void>;
    inputValue(selector: string): Promise<string>;
    keyboard: { press(key: string): Promise<void> };
    evaluate<R, A = undefined>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R>;
    close(): Promise<void>;
}

interface MinimalChromium {
    launch(options?: { headless?: boolean; executablePath?: string }): Promise<MinimalBrowser>;
}

function loadChromium(): MinimalChromium {
    const pwPath =
        process.env.PLAYWRIGHT_CORE ||
        path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
    const mod = require(pwPath) as { chromium: MinimalChromium };
    return mod.chromium;
}

function createStubRuntime(): ThreemaRuntime {
    let account = {
        identity: 'ALEX0001',
        nickname: 'Alex',
        deviceName: 'Web Desktop',
        sendReadReceipts: true,
        sendTypingIndicator: true,
        blockUnknown: false,
        blockedIdentities: [] as string[],
        d2mDeviceId: 'dev1234567890',
    };
    return {
        getStatus: () => ({
            state: 'ready',
            connected: true,
            ready: true,
            pinsLoaded: true,
            pinCount: 1,
            identity: 'ALEX0001',
        }),
        listConversations: async () => [],
        getConversation: async () => null,
        getMessages: async () => [],
        sendTextMessage: async () => ({ threemaMsgId: '1' }),
        sendFileMessage: async () => ({ threemaMsgId: '2' }),
        markRead: async () => undefined,
        getMedia: async () => null,
        getAccountSettings: async () => ({ ...account }),
        updateAccountSettings: async (patch) => {
            account = {
                ...account,
                ...(patch.nickname !== undefined ? { nickname: patch.nickname } : {}),
                ...(patch.deviceName !== undefined ? { deviceName: patch.deviceName } : {}),
                ...(patch.sendReadReceipts !== undefined ? { sendReadReceipts: patch.sendReadReceipts } : {}),
                ...(patch.sendTypingIndicator !== undefined ? { sendTypingIndicator: patch.sendTypingIndicator } : {}),
                ...(patch.blockUnknown !== undefined ? { blockUnknown: patch.blockUnknown } : {}),
                ...(patch.blockedIdentities !== undefined ? { blockedIdentities: [...patch.blockedIdentities] } : {}),
            };
            return { ...account };
        },
        onEvent: () => () => undefined,
        close: async () => undefined,
    };
}

interface LayoutCheckInput {
    readonly contextLabel: string;
    readonly requireUntruncatedRealNames: boolean;
}

describe('Settings Dialog Theme & Font Card Geometry (Chromium)', () => {
    it('never overlaps swatch dots with card borders/names across viewports, fonts, scales, and long names', async () => {
        const token = 'settings-layout-token-12345678';
        const meta = new CoreMetaStore(':memory:');
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [{ id: 'gui', scope: 'webgui', tokenSha256Hex: sha256Hex(token) }],
        });
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime: createStubRuntime(),
            webDir: path.join(repoRoot, 'web'),
        });

        const addr = await server.start();
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        const chromium = loadChromium();
        let browser: MinimalBrowser | undefined;

        try {
            browser = await chromium.launch({
                headless: true,
                ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
            });
            const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
            await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#token-input', { state: 'visible', timeout: 10000 });
            await page.fill('#token-input', token);
            await page.click('#login-submit');
            await page.waitForSelector('#settings-btn', { state: 'visible', timeout: 10000 });
            await page.click('#settings-btn');
            await page.waitForSelector('#settings-dialog[open] .theme-card', { state: 'visible', timeout: 10000 });

            // Inject synthetic stress-test theme cards to verify future/extreme names cannot break geometry.
            const injectSyntheticCards = async () => {
                await page.evaluate(() => {
                    const grid = document.getElementById('theme-grid');
                    if (!grid) return;
                    for (const el of grid.querySelectorAll('.theme-card[data-synthetic="true"]')) {
                        el.remove();
                    }
                    const samples = [
                        { id: 'synth-long-word', name: 'Supercalifragilisticexpialidocious', desc: 'Ein extrem langes ungetrenntes Wort.' },
                        { id: 'synth-multi-word', name: 'Catppuccin Mocha Macchiato Ultra', desc: 'Langer mehrteiliger Theme-Name.' },
                    ];
                    for (const s of samples) {
                        const card = document.createElement('button');
                        card.type = 'button';
                        card.className = 'theme-card';
                        card.setAttribute('role', 'radio');
                        card.setAttribute('aria-checked', 'false');
                        card.dataset.themeId = s.id;
                        card.dataset.synthetic = 'true';

                        const top = document.createElement('div');
                        top.className = 'theme-card-top';
                        const name = document.createElement('span');
                        name.className = 'theme-card-name';
                        name.textContent = s.name;
                        top.appendChild(name);

                        const swatches = document.createElement('span');
                        swatches.className = 'theme-swatches';
                        swatches.setAttribute('aria-hidden', 'true');
                        for (const hex of ['#1e1e2e', '#243b37', '#a6e3a1']) {
                            const dot = document.createElement('span');
                            dot.className = 'theme-swatch';
                            dot.style.background = hex;
                            swatches.appendChild(dot);
                        }
                        top.appendChild(swatches);
                        card.appendChild(top);

                        const desc = document.createElement('span');
                        desc.className = 'theme-card-desc';
                        desc.textContent = s.desc;
                        card.appendChild(desc);

                        grid.appendChild(card);
                    }
                });
            };

            const collectViolations = async (input: LayoutCheckInput): Promise<string[]> => {
                return page.evaluate((cfg: LayoutCheckInput) => {
                    const eps = 0.75;
                    const violations: string[] = [];
                    const grid = document.getElementById('theme-grid');
                    if (!grid) return [`${cfg.contextLabel}: missing #theme-grid`];

                    if (grid.scrollWidth > grid.clientWidth + 1) {
                        violations.push(
                            `${cfg.contextLabel}: #theme-grid horizontal overflow (scrollWidth=${grid.scrollWidth} > clientWidth=${grid.clientWidth})`,
                        );
                    }

                    const cards = Array.from(grid.querySelectorAll('.theme-card'));
                    if (cards.length < 10) {
                        violations.push(`${cfg.contextLabel}: expected >=10 theme cards, got ${cards.length}`);
                    }

                    for (const card of cards) {
                        const htmlCard = card as HTMLElement;
                        const id = htmlCard.dataset.themeId || 'unknown';
                        const isSynthetic = htmlCard.dataset.synthetic === 'true';
                        const cs = getComputedStyle(htmlCard);
                        const cardRect = htmlCard.getBoundingClientRect();
                        const innerLeft =
                            cardRect.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
                        const innerRight =
                            cardRect.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
                        const innerTop =
                            cardRect.top + parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop);
                        const innerBottom =
                            cardRect.bottom - parseFloat(cs.borderBottomWidth) - parseFloat(cs.paddingBottom);

                        if (htmlCard.scrollWidth > htmlCard.clientWidth + 1) {
                            violations.push(
                                `${cfg.contextLabel} [${id}]: card horizontal overflow (${htmlCard.scrollWidth} > ${htmlCard.clientWidth})`,
                            );
                        }

                        const top = htmlCard.querySelector('.theme-card-top') as HTMLElement | null;
                        const name = htmlCard.querySelector('.theme-card-name') as HTMLElement | null;
                        const swatches = htmlCard.querySelector('.theme-swatches') as HTMLElement | null;
                        const desc = htmlCard.querySelector('.theme-card-desc') as HTMLElement | null;
                        if (!top || !name || !swatches) {
                            violations.push(`${cfg.contextLabel} [${id}]: missing card header elements`);
                            continue;
                        }

                        if (top.scrollWidth > top.clientWidth + 1) {
                            violations.push(
                                `${cfg.contextLabel} [${id}]: .theme-card-top overflow (${top.scrollWidth} > ${top.clientWidth})`,
                            );
                        }
                        if (desc && desc.scrollWidth > desc.clientWidth + 1) {
                            violations.push(
                                `${cfg.contextLabel} [${id}]: .theme-card-desc overflow (${desc.scrollWidth} > ${desc.clientWidth})`,
                            );
                        }

                        const nameRect = name.getBoundingClientRect();
                        const swatchesRect = swatches.getBoundingClientRect();

                        if (nameRect.left < innerLeft - eps || nameRect.right > innerRight + eps) {
                            violations.push(
                                `${cfg.contextLabel} [${id}]: name outside card inner bounds (name=[${nameRect.left.toFixed(1)},${nameRect.right.toFixed(1)}] vs inner=[${innerLeft.toFixed(1)},${innerRight.toFixed(1)}])`,
                            );
                        }

                        if (
                            swatchesRect.left < innerLeft - eps ||
                            swatchesRect.right > innerRight + eps ||
                            swatchesRect.top < innerTop - eps ||
                            swatchesRect.bottom > innerBottom + eps
                        ) {
                            violations.push(
                                `${cfg.contextLabel} [${id}]: swatches outside card inner bounds (swatches=[${swatchesRect.left.toFixed(1)},${swatchesRect.right.toFixed(1)}] vs inner=[${innerLeft.toFixed(1)},${innerRight.toFixed(1)}], cardRight=${cardRect.right.toFixed(1)})`,
                            );
                        }

                        // Name and swatches must never overlap each other
                        const horizOverlap =
                            nameRect.left < swatchesRect.right - eps &&
                            swatchesRect.left < nameRect.right - eps;
                        const vertOverlap =
                            nameRect.top < swatchesRect.bottom - eps &&
                            swatchesRect.top < nameRect.bottom - eps;
                        if (horizOverlap && vertOverlap) {
                            violations.push(
                                `${cfg.contextLabel} [${id}]: name overlaps swatches (nameRight=${nameRect.right.toFixed(1)} > swatchesLeft=${swatchesRect.left.toFixed(1)})`,
                            );
                        }

                        // Every swatch dot must remain circular and inside inner padding box
                        const dots = Array.from(swatches.querySelectorAll('.theme-swatch'));
                        for (let i = 0; i < dots.length; i++) {
                            const r = (dots[i] as HTMLElement).getBoundingClientRect();
                            if (
                                r.left < innerLeft - eps ||
                                r.right > innerRight + eps ||
                                r.top < innerTop - eps ||
                                r.bottom > innerBottom + eps
                            ) {
                                violations.push(
                                    `${cfg.contextLabel} [${id}]: dot #${i} overlaps padding/border (dotRight=${r.right.toFixed(1)} > innerRight=${innerRight.toFixed(1)}, cardRight=${cardRect.right.toFixed(1)})`,
                                );
                            }
                            if (r.width < 10 || Math.abs(r.width - r.height) > 0.75) {
                                violations.push(
                                    `${cfg.contextLabel} [${id}]: dot #${i} deformed (${r.width.toFixed(1)}x${r.height.toFixed(1)})`,
                                );
                            }
                        }

                        // Shipped themes should remain fully legible (not truncated) on normal scale
                        if (cfg.requireUntruncatedRealNames && !isSynthetic) {
                            if (name.scrollWidth > name.clientWidth + 1) {
                                violations.push(
                                    `${cfg.contextLabel} [${id}]: real theme name "${name.textContent}" was truncated (scrollWidth=${name.scrollWidth} > clientWidth=${name.clientWidth})`,
                                );
                            }
                        }
                    }

                    // Also verify font cards don't overflow horizontally
                    for (const opt of Array.from(document.querySelectorAll('#font-grid .font-option'))) {
                        const el = opt as HTMLElement;
                        if (el.scrollWidth > el.clientWidth + 1) {
                            violations.push(
                                `${cfg.contextLabel} [font:${el.dataset.fontId}]: font-option overflow (${el.scrollWidth} > ${el.clientWidth})`,
                            );
                        }
                    }

                    return violations;
                }, input);
            };

            const collectFontViolations = async (contextLabel: string): Promise<string[]> => {
                await page.click('#appearance-tab-fonts');
                await page.waitForSelector('#appearance-panel-fonts:not([hidden]) .font-option', { state: 'visible', timeout: 5000 });
                const v = await page.evaluate((lbl: string) => {
                    const violations: string[] = [];
                    for (const opt of Array.from(document.querySelectorAll('#font-grid .font-option'))) {
                        const el = opt as HTMLElement;
                        if (el.scrollWidth > el.clientWidth + 1) {
                            violations.push(
                                `${lbl} [font:${el.dataset.fontId}]: font-option overflow (${el.scrollWidth} > ${el.clientWidth})`,
                            );
                        }
                    }
                    return violations;
                }, contextLabel);
                await page.click('#appearance-tab-themes');
                await page.waitForSelector('#appearance-panel-themes:not([hidden]) .theme-card', { state: 'visible', timeout: 5000 });
                return v;
            };

            const allViolations: string[] = [];

            const viewports = [
                { name: 'desktop-1280', width: 1280, height: 900, checkUntruncated: true },
                { name: 'half-960', width: 960, height: 800, checkUntruncated: true },
                { name: 'mobile-390', width: 390, height: 844, checkUntruncated: true },
                { name: 'mobile-360', width: 360, height: 780, checkUntruncated: true },
                { name: 'narrow-320', width: 320, height: 640, checkUntruncated: false },
            ];

            const fontIds = ['system', 'inter', 'plus-jakarta-sans', 'space-grotesk', 'atkinson', 'recursive', 'jetbrains-mono', 'openmono'];

            // 1. Test default font across all viewports
            for (const vp of viewports) {
                await page.setViewportSize({ width: vp.width, height: vp.height });
                await injectSyntheticCards();
                const v = await collectViolations({
                    contextLabel: `${vp.name}/system/normal`,
                    requireUntruncatedRealNames: vp.checkUntruncated,
                });
                allViolations.push(...v);
                allViolations.push(...(await collectFontViolations(`${vp.name}/system/normal`)));
            }

            // 2. Test wide sans & monospace fonts at desktop (1280) and mobile (360)
            for (const fontId of fontIds) {
                await page.click('#appearance-tab-fonts');
                await page.click(`#font-grid .font-option[data-font-id="${fontId}"]`);
                await page.click('#appearance-tab-themes');
                await page.evaluate(async () => {
                    await document.fonts.ready;
                });
                for (const vp of [
                    { name: 'desktop-1280', width: 1280, height: 900 },
                    { name: 'mobile-360', width: 360, height: 780 },
                ]) {
                    await page.setViewportSize({ width: vp.width, height: vp.height });
                    await injectSyntheticCards();
                    const v = await collectViolations({
                        contextLabel: `${vp.name}/${fontId}/normal`,
                        requireUntruncatedRealNames: true,
                    });
                    allViolations.push(...v);
                }
            }

            // 3. Test textScale=xlarge + simulated OS 125% root font-size on widest font
            await page.click('#appearance-tab-fonts');
            await page.click('#font-grid .font-option[data-font-id="jetbrains-mono"]');
            await page.click('#appearance-tab-themes');
            await page.click('#scale-segmented .seg-btn[data-scale="xlarge"]');
            await page.evaluate(async () => {
                document.documentElement.style.fontSize = '125%';
                await document.fonts.ready;
            });
            for (const vp of [
                { name: 'desktop-1280', width: 1280, height: 900 },
                { name: 'mobile-360', width: 360, height: 780 },
            ]) {
                await page.setViewportSize({ width: vp.width, height: vp.height });
                await injectSyntheticCards();
                const v = await collectViolations({
                    contextLabel: `${vp.name}/jetbrains-mono/xlarge+os125`,
                    requireUntruncatedRealNames: false,
                });
                allViolations.push(...v);
            }

            assert.equal(
                allViolations.length,
                0,
                `Found ${allViolations.length} settings layout violation(s):\n${allViolations.slice(0, 25).join('\n')}`,
            );
        } finally {
            if (browser) await browser.close();
            await server.close();
            meta.close();
        }
    });

    it('enforces responsive Desktop split / Mobile Master-Detail, disabled sub-controls, and account dirty-guard', async () => {
        const token = 'settings-nav-token-12345678';
        const meta = new CoreMetaStore(':memory:');
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [{ id: 'gui', scope: 'webgui', tokenSha256Hex: sha256Hex(token) }],
        });
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime: createStubRuntime(),
            webDir: path.join(repoRoot, 'web'),
        });

        const addr = await server.start();
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        const chromium = loadChromium();
        let browser: MinimalBrowser | undefined;

        try {
            browser = await chromium.launch({
                headless: true,
                ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
            });
            const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
            await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#token-input', { state: 'visible', timeout: 10000 });
            await page.fill('#token-input', token);
            await page.click('#login-submit');
            await page.waitForSelector('#settings-btn', { state: 'visible', timeout: 10000 });

            // 1. Desktop 2-pane split
            await page.click('#settings-btn');
            await page.waitForSelector('#settings-dialog[open]', { state: 'visible', timeout: 5000 });
            const desktopState = await page.evaluate(() => {
                const dlg = document.getElementById('settings-dialog')!;
                const nav = document.getElementById('settings-nav')!.getBoundingClientRect();
                const detail = document.getElementById('settings-detail')!.getBoundingClientRect();
                const back = document.getElementById('settings-back') as HTMLButtonElement;
                return {
                    viewport: dlg.dataset.settingsViewport,
                    depth: dlg.dataset.settingsDepth,
                    category: dlg.dataset.settingsCategory,
                    appearanceTab: dlg.dataset.appearanceTab,
                    navWidth: nav.width,
                    detailLeft: detail.left,
                    navRight: nav.right,
                    backHidden: back.hidden,
                    detailScrollHeight: document.getElementById('settings-detail')!.scrollHeight,
                };
            });
            assert.equal(desktopState.viewport, 'desktop');
            assert.equal(desktopState.depth, 'detail');
            assert.equal(desktopState.category, 'appearance');
            assert.equal(desktopState.appearanceTab, 'themes');
            assert.equal(desktopState.backHidden, true);
            assert.ok(desktopState.navWidth >= 180, `Expected desktop nav rail, got ${desktopState.navWidth}`);
            assert.ok(desktopState.detailLeft >= desktopState.navRight - 2, 'Detail pane should sit right of nav rail');
            assert.ok(desktopState.detailScrollHeight <= 1200, `Appearance Themes pane height ${desktopState.detailScrollHeight} exceeded 1200px`);

            // 2. Appearance sub-tabs (Themes <-> Schriftarten)
            await page.click('#appearance-tab-fonts');
            const fontsTabState = await page.evaluate(() => ({
                tab: document.getElementById('settings-dialog')!.dataset.appearanceTab,
                themesHidden: document.getElementById('appearance-panel-themes')!.hidden,
                fontsHidden: document.getElementById('appearance-panel-fonts')!.hidden,
            }));
            assert.equal(fontsTabState.tab, 'fonts');
            assert.equal(fontsTabState.themesHidden, true);
            assert.equal(fontsTabState.fontsHidden, false);

            // 3. Input & Dictation pane: disabled features hide sub-controls
            await page.click('.settings-nav-item[data-settings-nav="input"]');
            await page.waitForSelector('#settings-pane-input:not([hidden])', { state: 'visible', timeout: 5000 });
            const dictationHidden = await page.evaluate(() => document.getElementById('dictation-subcontrols')!.hidden);
            assert.equal(dictationHidden, true, 'Unconfigured dictation should hide language & cleanup sub-controls');

            // Word prediction defaults to OFF -> sub-controls start hidden
            const wpDefaultState = await page.evaluate(() => ({
                sensHidden: document.getElementById('word-predict-sensitivity-segmented')!.hidden,
                kpiHidden: document.getElementById('word-predict-kpi-row')!.hidden,
            }));
            assert.equal(wpDefaultState.sensHidden, true);
            assert.equal(wpDefaultState.kpiHidden, true);

            await page.click('#word-predict-segmented .seg-btn[data-word-predict="on"]');
            const wpOnState = await page.evaluate(() => ({
                sensHidden: document.getElementById('word-predict-sensitivity-segmented')!.hidden,
                kpiHidden: document.getElementById('word-predict-kpi-row')!.hidden,
            }));
            assert.equal(wpOnState.sensHidden, false);
            assert.equal(wpOnState.kpiHidden, false);

            await page.click('#word-predict-segmented .seg-btn[data-word-predict="off"]');
            const wpOffState = await page.evaluate(() => ({
                sensHidden: document.getElementById('word-predict-sensitivity-segmented')!.hidden,
                kpiHidden: document.getElementById('word-predict-kpi-row')!.hidden,
            }));
            assert.equal(wpOffState.sensHidden, true);
            assert.equal(wpOffState.kpiHidden, true);

            // 4. Account dirty-guard (category switch, Esc, resize preservation, discard, save)
            await page.click('.settings-nav-item[data-settings-nav="account"]');
            await page.waitForSelector('#threema-account-settings:not([hidden])', { state: 'visible', timeout: 5000 });
            assert.equal(await page.inputValue('#threema-nickname-input'), 'Alex');

            await page.fill('#threema-nickname-input', 'Alex Unsaved');
            const dirtyState = await page.evaluate(() => {
                const dlg = document.getElementById('settings-dialog')!;
                return {
                    dirty: dlg.dataset.accountDirty,
                    closedby: dlg.getAttribute('closedby'),
                };
            });
            assert.equal(dirtyState.dirty, 'true');
            assert.equal(dirtyState.closedby, 'closerequest');

            // Attempt category switch while dirty -> discard bar opens, stays on account
            await page.click('.settings-nav-item[data-settings-nav="app"]');
            const blockedSwitch = await page.evaluate(() => {
                const dlg = document.getElementById('settings-dialog')!;
                return {
                    category: dlg.dataset.settingsCategory,
                    discardOpen: dlg.dataset.discardOpen,
                    barHidden: document.getElementById('settings-discard-bar')!.hidden,
                };
            });
            assert.equal(blockedSwitch.category, 'account');
            assert.equal(blockedSwitch.discardOpen, 'true');
            assert.equal(blockedSwitch.barHidden, false);

            // Cancel discard -> edits preserved
            await page.click('#settings-discard-cancel');
            assert.equal(await page.inputValue('#threema-nickname-input'), 'Alex Unsaved');

            // Esc while dirty -> dialog stays open, discard bar appears
            await page.keyboard.press('Escape');
            const blockedEsc = await page.evaluate(() => {
                const dlg = document.getElementById('settings-dialog') as HTMLDialogElement;
                return { open: dlg.open, discardOpen: dlg.dataset.discardOpen };
            });
            assert.equal(blockedEsc.open, true);
            assert.equal(blockedEsc.discardOpen, 'true');
            await page.click('#settings-discard-cancel');

            // Resize Desktop -> Mobile while dirty preserves account category & draft
            await page.setViewportSize({ width: 390, height: 844 });
            await page.waitForSelector('#settings-dialog[data-settings-viewport="mobile"]', { state: 'visible', timeout: 5000 });
            const resizedState = await page.evaluate(() => {
                const dlg = document.getElementById('settings-dialog')!;
                return {
                    viewport: dlg.dataset.settingsViewport,
                    depth: dlg.dataset.settingsDepth,
                    category: dlg.dataset.settingsCategory,
                    dirty: dlg.dataset.accountDirty,
                };
            });
            assert.equal(resizedState.viewport, 'mobile');
            assert.equal(resizedState.depth, 'detail');
            assert.equal(resizedState.category, 'account');
            assert.equal(resizedState.dirty, 'true');
            assert.equal(await page.inputValue('#threema-nickname-input'), 'Alex Unsaved');

            // Mobile Back while dirty -> discard bar opens; confirming discards draft & returns to list
            await page.click('#settings-back');
            assert.equal(
                await page.evaluate(() => document.getElementById('settings-dialog')!.dataset.discardOpen),
                'true',
            );
            await page.click('#settings-discard-confirm');
            const afterDiscard = await page.evaluate(() => {
                const dlg = document.getElementById('settings-dialog')!;
                return {
                    depth: dlg.dataset.settingsDepth,
                    dirty: dlg.dataset.accountDirty,
                    discardOpen: dlg.dataset.discardOpen,
                    navVisible: getComputedStyle(document.getElementById('settings-nav')!).display !== 'none',
                    detailHidden: getComputedStyle(document.getElementById('settings-detail')!).display === 'none',
                };
            });
            assert.equal(afterDiscard.depth, 'list');
            assert.equal(afterDiscard.dirty, 'false');
            assert.equal(afterDiscard.discardOpen, 'false');
            assert.equal(afterDiscard.navVisible, true);
            assert.equal(afterDiscard.detailHidden, true);

            // 5. Mobile Master-Detail fresh open + Back stack (2 -> 1 -> 0)
            await page.click('#settings-close');
            await page.waitForSelector('#settings-dialog:not([open])', { state: 'attached', timeout: 5000 });

            await page.click('#settings-btn');
            await page.waitForSelector('#settings-dialog[open]', { state: 'visible', timeout: 5000 });
            const mobileList = await page.evaluate(() => ({
                viewport: document.getElementById('settings-dialog')!.dataset.settingsViewport,
                depth: document.getElementById('settings-dialog')!.dataset.settingsDepth,
                backHidden: (document.getElementById('settings-back') as HTMLButtonElement).hidden,
            }));
            assert.equal(mobileList.viewport, 'mobile');
            assert.equal(mobileList.depth, 'list');
            assert.equal(mobileList.backHidden, true);

            await page.click('.settings-nav-item[data-settings-nav="app"]');
            const mobileDetail = await page.evaluate(() => ({
                depth: document.getElementById('settings-dialog')!.dataset.settingsDepth,
                category: document.getElementById('settings-dialog')!.dataset.settingsCategory,
                backHidden: (document.getElementById('settings-back') as HTMLButtonElement).hidden,
                title: document.getElementById('settings-title')!.textContent,
            }));
            assert.equal(mobileDetail.depth, 'detail');
            assert.equal(mobileDetail.category, 'app');
            assert.equal(mobileDetail.backHidden, false);
            assert.equal(mobileDetail.title, 'App & Gerät');

            // Browser Back from mobile detail -> returns to mobile list without closing dialog
            await page.evaluate(() => history.back());
            await page.waitForSelector('#settings-dialog[open][data-settings-depth="list"]', { state: 'visible', timeout: 5000 });
            // Second Browser Back -> closes dialog cleanly
            await page.evaluate(() => history.back());
            await page.waitForSelector('#settings-dialog:not([open])', { state: 'attached', timeout: 5000 });
        } finally {
            if (browser) await browser.close();
            await server.close();
            meta.close();
        }
    });

    it('hides irrelevant Browser-Benachrichtigungen and PWA install controls inside Desktop App host', async () => {
        const token = 'settings-desktop-host-token-12345678';
        const meta = new CoreMetaStore(':memory:');
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [{ id: 'gui', scope: 'webgui', tokenSha256Hex: sha256Hex(token) }],
        });
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime: createStubRuntime(),
            webDir: path.join(repoRoot, 'web'),
        });

        const addr = await server.start();
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        const chromium = loadChromium();
        let browser: MinimalBrowser | undefined;

        try {
            browser = await chromium.launch({
                headless: true,
                ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
            });

            // Case A: regular browser shows Browser-Benachrichtigungen
            const browserPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
            await browserPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await browserPage.waitForSelector('#token-input', { state: 'visible', timeout: 10000 });
            await browserPage.fill('#token-input', token);
            await browserPage.click('#login-submit');
            await browserPage.waitForSelector('#settings-btn', { state: 'visible', timeout: 10000 });
            await browserPage.click('#settings-btn');
            await browserPage.waitForSelector('#settings-dialog[open]', { state: 'visible', timeout: 5000 });
            await browserPage.click('.settings-nav-item[data-settings-nav="app"]');
            const browserAppState = await browserPage.evaluate(() => ({
                notifHidden: (document.getElementById('settings-web-notif-section') as HTMLElement).hidden,
                subApp: document.getElementById('settings-sub-app')?.textContent?.trim(),
            }));
            assert.equal(browserAppState.notifHidden, false);
            assert.equal(browserAppState.subApp, 'Benachrichtigungen aus');
            await browserPage.close();

            // Case B: Desktop App host (WebView2 fallback + Navigator.prototype.install present) hides both
            const desktopPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
            await desktopPage.addInitScript(`
                window.chrome = { webview: {} };
                if (typeof Navigator !== 'undefined') {
                    Navigator.prototype.install = async () => {};
                }
            `);
            await desktopPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await desktopPage.waitForSelector('#token-input', { state: 'visible', timeout: 10000 });
            await desktopPage.fill('#token-input', token);
            await desktopPage.click('#login-submit');
            await desktopPage.waitForSelector('#settings-btn', { state: 'visible', timeout: 10000 });
            await desktopPage.click('#settings-btn');
            await desktopPage.waitForSelector('#settings-dialog[open]', { state: 'visible', timeout: 5000 });
            await desktopPage.click('.settings-nav-item[data-settings-nav="app"]');
            const desktopAppState = await desktopPage.evaluate(() => ({
                notifHidden: (document.getElementById('settings-web-notif-section') as HTMLElement).hidden,
                installHidden: (document.getElementById('install-btn') as HTMLButtonElement).hidden,
                logoutVisible: !(document.getElementById('logout-btn') as HTMLButtonElement).hidden,
                subApp: document.getElementById('settings-sub-app')?.textContent?.trim(),
            }));
            assert.equal(desktopAppState.notifHidden, true);
            assert.equal(desktopAppState.installHidden, true);
            assert.equal(desktopAppState.logoutVisible, true);
            assert.equal(desktopAppState.subApp, 'Desktop-App · Sitzung');
            await desktopPage.close();
        } finally {
            if (browser) await browser.close();
            await server.close();
            meta.close();
        }
    });
});
