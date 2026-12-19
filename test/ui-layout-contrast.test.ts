import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AuthEngine } from '../src/auth.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import type { ThreemaRuntime } from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, '../web');
const desktopUiDir = path.resolve(__dirname, '../desktop/ui');
const require = createRequire(import.meta.url);

function loadChromium() {
    const pwPath =
        process.env.PLAYWRIGHT_CORE ||
        path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
    const mod = require(pwPath) as {
        chromium: {
            launch(opts?: { headless?: boolean; executablePath?: string }): Promise<{
                newContext(opts?: Record<string, unknown>): Promise<{
                    newPage(): Promise<any>;
                    close(): Promise<void>;
                }>;
                close(): Promise<void>;
            }>;
        };
    };
    return mod.chromium;
}

function createRuntime(): ThreemaRuntime {
    const now = Date.now();
    const convs = [
        {
            chatId: 'contact:ALICE001',
            type: 'contact' as const,
            identity: 'ALICE001',
            displayName: 'Alice Example',
            unreadCount: 2,
            pinned: true,
            archived: false,
            lastMessagePreview: 'Hallo zusammen',
            lastMessageDirection: 'inbound' as const,
            lastMessageStatus: 'received',
            lastActivityAt: new Date(now - 60_000).toISOString(),
            verificationLevel: 'fully-verified',
            hasAvatar: false,
            color: 'teal',
        },
        {
            chatId: 'contact:BOB00002',
            type: 'contact' as const,
            identity: 'BOB00002',
            displayName: 'Bob Tester',
            unreadCount: 0,
            pinned: false,
            archived: false,
            lastMessagePreview: 'Bis morgen!',
            lastMessageDirection: 'outbound' as const,
            lastMessageStatus: 'read',
            lastActivityAt: new Date(now - 120_000).toISOString(),
            verificationLevel: 'server-verified',
            hasAvatar: false,
            color: 'blue',
        },
    ];

    const msgs = Array.from({ length: 12 }, (_, i) => ({
        id: String(7000 + i),
        chatId: 'contact:ALICE001',
        direction: i % 2 === 0 ? 'inbound' : 'outbound',
        kind: 'regular',
        text: `Testnachricht ${i + 1}`,
        status: {
            state: 'read',
            createdAt: new Date(now - (12 - i) * 60_000).toISOString(),
        },
    }));

    return {
        getStatus: () => ({
            state: 'ready',
            connected: true,
            ready: true,
            pinsLoaded: true,
            pinCount: 1,
            identity: 'ALEX0001',
        }),
        listConversations: async () => convs as never,
        getConversation: async (chatId: string) => (convs.find((c) => c.chatId === chatId) ?? null) as never,
        getConversationDetails: async (chatId: string) => {
            const c = convs.find((x) => x.chatId === chatId);
            if (!c) return null;
            return {
                chatId: c.chatId,
                type: 'contact',
                identity: c.identity,
                displayName: c.displayName,
                firstName: c.displayName,
                lastName: '',
                pinned: c.pinned,
                archived: c.archived,
                isBlocked: false,
                verificationLevel: c.verificationLevel,
                totalMessageCount: 12,
                lastActivityAt: c.lastActivityAt,
            } as never;
        },
        getMessages: async (chatId: string) => (chatId === 'contact:ALICE001' ? msgs : []) as never,
        sendTextMessage: async () => ({ threemaMsgId: `sent-${Date.now()}` }),
        sendFileMessage: async () => ({ threemaMsgId: `file-${Date.now()}` }),
        markRead: async () => undefined,
        getMedia: async () => null,
        onEvent: () => () => undefined,
        close: async () => undefined,
    };
}

async function findSub12pxTextNodes(page: any): Promise<Array<{ selector: string; text: string; fontSize: number }>> {
    return page.evaluate(() => {
        const violations: Array<{ selector: string; text: string; fontSize: number }> = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        const seen = new Set<Element>();
        let node: Node | null;
        while ((node = walker.nextNode())) {
            const text = (node.textContent || '').trim();
            if (!text) continue;
            const el = node.parentElement;
            if (!el || seen.has(el)) continue;
            seen.add(el);
            if (el.closest('[hidden], .visually-hidden')) continue;
            const style = getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            const fs = parseFloat(style.fontSize);
            if (Number.isFinite(fs) && fs < 11.95) {
                const tag = el.tagName.toLowerCase();
                const id = el.id ? `#${el.id}` : '';
                const cls = typeof el.className === 'string' && el.className.trim()
                    ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
                    : '';
                violations.push({ selector: `${tag}${id}${cls}`, text: text.slice(0, 40), fontSize: fs });
            }
        }
        return violations;
    });
}

describe('Desktop standby, edge alignment, high contrast, and typography floor (Chromium E2E)', () => {
    it('enforces desktop 2-column standby, Edge-Fitts 0px bounds, prefers-contrast optical weight reset, and >=12px font floor on /', async () => {
        const token = 'wave3-ui-invariants-token-12345';
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-wave3-'));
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
            runtime: createRuntime(),
            webDir,
            displayName: 'Alex',
        });

        const addr = await server.start();
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        const browser = await loadChromium().launch({
            headless: true,
            ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
        });
        const pageErrors: string[] = [];

        try {
            // --- 1. Standard WebGUI (/) ---
            const ctx = await browser.newContext({ viewport: { width: 1280, height: 760 } });
            const page = await ctx.newPage();
            page.on('pageerror', (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));

            await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#token-input', { state: 'visible' });
            await page.fill('#token-input', token);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row[data-chat-id="contact:ALICE001"]', { state: 'visible' });

            // Desktop 2-column standby before opening any chat
            const standbyGeom = await page.evaluate(() => {
                const sb = document.querySelector('.sidebar')!.getBoundingClientRect();
                const st = document.getElementById('desktop-standby')!.getBoundingClientRect();
                return {
                    sidebarWidth: sb.width,
                    standbyVisible: st.width > 400 && st.height > 400,
                    standbyLeft: st.left,
                };
            });
            assert.equal(standbyGeom.standbyVisible, true, 'desktop standby pane must be visible when no chat is open');
            assert.ok(standbyGeom.sidebarWidth >= 260 && standbyGeom.sidebarWidth <= 340, `desktop standby sidebar width should stay in desktop column range, got ${standbyGeom.sidebarWidth}`);

            // Sub-12px font floor on standby view
            const stdStandbySub12 = await findSub12pxTextNodes(page);
            assert.deepEqual(stdStandbySub12, [], `Standard standby has sub-12px text: ${JSON.stringify(stdStandbySub12)}`);

            // Open Alice -> sidebar width must NOT jump (0px delta)
            await page.click('.chat-row[data-chat-id="contact:ALICE001"] .chat-row-main');
            await page.waitForSelector('.msg-row[data-message-id="7011"]', { state: 'visible' });
            const openGeom = await page.evaluate(() => ({
                sidebarWidth: document.querySelector('.sidebar')!.getBoundingClientRect().width,
                settingsTop: document.getElementById('settings-btn')!.getBoundingClientRect().top,
                backTop: document.getElementById('back-btn')!.getBoundingClientRect().top,
                messagesRight: document.getElementById('messages-scroll')!.getBoundingClientRect().right,
                innerWidth: window.innerWidth,
            }));
            assert.equal(
                Math.round(openGeom.sidebarWidth),
                Math.round(standbyGeom.sidebarWidth),
                `sidebar width must not jump on chat open (${standbyGeom.sidebarWidth} -> ${openGeom.sidebarWidth})`,
            );
            // Edge-Fitts 0px anchors on desktop fine pointer
            assert.equal(Math.round(openGeom.settingsTop), 0, '#settings-btn must sit flush at top edge (0px)');
            assert.equal(Math.round(openGeom.backTop), 0, '#back-btn must sit flush at top edge (0px)');
            assert.equal(Math.round(openGeom.messagesRight), openGeom.innerWidth, '#messages-scroll scrollbar must sit flush at right edge (0px)');

            // Sub-12px font floor on open chat view
            const stdOpenSub12 = await findSub12pxTextNodes(page);
            assert.deepEqual(stdOpenSub12, [], `Standard open chat has sub-12px text: ${JSON.stringify(stdOpenSub12)}`);

            // Mobile <= 720px hides standby and uses full-width single column
            await page.setViewportSize({ width: 520, height: 820 });
            await page.click('#back-btn');
            await page.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));
            const mobileGeom = await page.evaluate(() => ({
                sidebarWidth: document.querySelector('.sidebar')!.getBoundingClientRect().width,
                standbyDisplay: getComputedStyle(document.getElementById('desktop-standby')!).display,
            }));
            assert.equal(mobileGeom.standbyDisplay, 'none', 'desktop standby must hide on mobile <=720px');
            assert.equal(Math.round(mobileGeom.sidebarWidth), 520, 'mobile sidebar must span full viewport');

            // High-Contrast / prefers-contrast: more resets dark-mode optical weight thinning
            await page.setViewportSize({ width: 1280, height: 760 });
            await page.emulateMedia({ colorScheme: 'dark', contrast: 'no-preference' });
            const normalDark = await page.evaluate(() => {
                const s = getComputedStyle(document.documentElement);
                return {
                    fwReg: s.getPropertyValue('--fw-regular').trim(),
                    fwBold: s.getPropertyValue('--fw-bold').trim(),
                    track: s.getPropertyValue('--scrollbar-track').trim(),
                };
            });
            assert.equal(normalDark.fwReg, '365', 'normal dark mode applies optical weight 365');
            assert.equal(normalDark.fwBold, '565', 'normal dark mode applies optical bold 565');

            await page.emulateMedia({ colorScheme: 'dark', contrast: 'more' });
            const highContrastAutoDark = await page.evaluate(() => {
                const s = getComputedStyle(document.documentElement);
                return {
                    fwReg: s.getPropertyValue('--fw-regular').trim(),
                    fwBold: s.getPropertyValue('--fw-bold').trim(),
                    track: s.getPropertyValue('--scrollbar-track').trim(),
                };
            });
            assert.equal(highContrastAutoDark.fwReg, '400', 'prefers-contrast: more must reset --fw-regular to 400');
            assert.equal(highContrastAutoDark.fwBold, '700', 'prefers-contrast: more must reset --fw-bold to 700');
            assert.notEqual(highContrastAutoDark.track, 'transparent', 'prefers-contrast: more must give scrollbar a visible track');

            // Also verify explicit <meta name="color-scheme" content="dark"> under prefers-contrast: more
            await page.evaluate(() => {
                document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', 'dark');
            });
            const highContrastExplicitDark = await page.evaluate(() => {
                const s = getComputedStyle(document.documentElement);
                return {
                    fwReg: s.getPropertyValue('--fw-regular').trim(),
                    fwBold: s.getPropertyValue('--fw-bold').trim(),
                };
            });
            assert.equal(highContrastExplicitDark.fwReg, '400', 'explicit dark meta + prefers-contrast: more must stay 400');
            assert.equal(highContrastExplicitDark.fwBold, '700', 'explicit dark meta + prefers-contrast: more must stay 700');

            // Forced-colors active smoke check (also resets optical weight)
            await page.emulateMedia({ colorScheme: 'dark', contrast: 'no-preference', forcedColors: 'active' });
            const forcedDark = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--fw-regular').trim());
            assert.equal(forcedDark, '400', 'forced-colors: active must disable optical weight thinning');

            await ctx.close();
            assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
        } finally {
            await browser.close();
            await server.close();
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('verifies desktop/ui settings shell invariants (URL normalization, static labels, button order, confirm modal, >=12px floor, contrast)', async () => {
        const mime: Record<string, string> = {
            '.html': 'text/html; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.js': 'text/javascript; charset=utf-8',
        };
        const httpServer = http.createServer((req, res) => {
            const urlPath = (req.url || '/').split('?')[0] || '/';
            const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
            const full = path.resolve(desktopUiDir, rel);
            if (!full.startsWith(desktopUiDir) || !fs.existsSync(full)) {
                res.writeHead(404);
                res.end('Not found');
                return;
            }
            const ext = path.extname(full);
            res.writeHead(200, { 'content-type': mime[ext] || 'application/octet-stream' });
            res.end(fs.readFileSync(full));
        });
        await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
        const port = (httpServer.address() as { port: number }).port;
        const baseUrl = `http://127.0.0.1:${port}/`;

        const browser = await loadChromium().launch({
            headless: true,
            ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
        });
        const pageErrors: string[] = [];

        try {
            const ctx = await browser.newContext({ viewport: { width: 640, height: 820 } });
            const page = await ctx.newPage();
            page.on('pageerror', (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));

            await page.addInitScript(() => {
                const calls: Array<{ cmd: string; args: unknown }> = [];
                (window as any).__tauriCalls = calls;
                (window as any).__TAURI__ = {
                    core: {
                        invoke: async (cmd: string, args?: unknown) => {
                            calls.push({ cmd, args });
                            if (cmd === 'get_settings_state') {
                                return {
                                    mode: 'remote',
                                    serverUrl: 'https://dreimal.example:18820',
                                    hasToken: true,
                                    connectionState: 'connected',
                                    displayName: 'Alex',
                                    idleMode: 'unload_webview',
                                    notificationsEnabled: true,
                                    showPreview: true,
                                    notificationSound: true,
                                    autostartEnabled: false,
                                    localBundleAvailable: true,
                                    localPaired: true,
                                    localRunning: false,
                                };
                            }
                            if (cmd === 'test_connection') {
                                return { displayName: 'Alex', profile: 'alex', scope: 'webgui', state: 'ready' };
                            }
                            if (cmd === 'clear_saved_token') {
                                return { ok: true };
                            }
                            if (cmd === 'save_settings') {
                                return {
                                    mode: 'remote',
                                    hasToken: true,
                                    connectionState: 'connected',
                                    displayName: 'Alex',
                                    localPaired: true,
                                    localRunning: false,
                                };
                            }
                            return {};
                        },
                    },
                    event: {
                        listen: async () => () => undefined,
                    },
                };
            });

            await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#save-btn', { state: 'visible' });

            // 1. Sub-12px font floor across desktop/ui
            const desktopSub12 = await findSub12pxTextNodes(page);
            assert.deepEqual(desktopSub12, [], `desktop/ui has sub-12px text: ${JSON.stringify(desktopSub12)}`);

            // 2. Primary action button keeps static label across Remote <-> Local switch & sits left of secondary
            const initialSaveLabel = (await page.locator('#save-btn').textContent())?.trim();
            assert.equal(initialSaveLabel, 'Speichern & Öffnen');
            const btnOrder = await page.evaluate(() => ({
                saveLeft: document.getElementById('save-btn')!.getBoundingClientRect().left,
                testLeft: document.getElementById('test-btn')!.getBoundingClientRect().left,
            }));
            assert.ok(btnOrder.saveLeft < btnOrder.testLeft, 'Windows/Web dialog footer must place primary button before secondary');

            await page.click('#mode-tab-local');
            assert.equal((await page.locator('#save-btn').textContent())?.trim(), initialSaveLabel, '#save-btn label must stay static in Local mode');
            await page.click('#mode-tab-remote');
            assert.equal((await page.locator('#save-btn').textContent())?.trim(), initialSaveLabel, '#save-btn label must stay static back in Remote mode');

            // 3. Postel URL normalization & inline validation with focus on invalid field
            await page.fill('#server-url', 'http://');
            await page.click('#test-btn');
            assert.equal(await page.locator('#server-url').getAttribute('aria-invalid'), 'true');
            assert.equal(await page.evaluate(() => document.activeElement?.id), 'server-url');

            await page.fill('#server-url', '  localhost:18820/  ');
            await page.click('#test-btn');
            await page.waitForFunction(() =>
                (document.getElementById('feedback')?.textContent || '').includes('Verbindung OK'),
            );
            assert.equal(await page.inputValue('#server-url'), 'http://localhost:18820');

            await page.fill('#server-url', 'dreimal.example.com:18820///');
            await page.click('#save-btn');
            await page.waitForFunction(() =>
                ((window as any).__tauriCalls as Array<{ cmd: string }>).some((c) => c.cmd === 'save_settings'),
            );
            const saveCall = await page.evaluate(() =>
                ((window as any).__tauriCalls as Array<{ cmd: string; args: any }>).find((c) => c.cmd === 'save_settings'),
            );
            assert.equal(saveCall.args.input.serverUrl, 'https://dreimal.example.com:18820');

            // 4. Destructive clear-token modal focuses #confirm-cancel, Escape aborts, OK invokes clear_saved_token
            await page.click('#clear-token-btn');
            await page.waitForSelector('#confirm-dialog[open]');
            assert.equal(await page.evaluate(() => document.activeElement?.id), 'confirm-cancel', 'destructive modal must focus Cancel by default');
            await page.keyboard.press('Escape');
            await page.waitForFunction(() => !document.getElementById('confirm-dialog')?.hasAttribute('open'));
            const clearedAfterEsc = await page.evaluate(() =>
                ((window as any).__tauriCalls as Array<{ cmd: string }>).some((c) => c.cmd === 'clear_saved_token'),
            );
            assert.equal(clearedAfterEsc, false, 'Escape on destructive confirm must not invoke clear_saved_token');

            await page.click('#clear-token-btn');
            await page.waitForSelector('#confirm-dialog[open]');
            await page.click('#confirm-ok');
            await page.waitForFunction(() =>
                ((window as any).__tauriCalls as Array<{ cmd: string }>).some((c) => c.cmd === 'clear_saved_token'),
            );

            // 5. High-contrast mode strengthens desktop/ui borders without errors
            await page.emulateMedia({ colorScheme: 'dark', contrast: 'more' });
            const borderWidth = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.card')!).borderTopWidth));
            assert.ok(borderWidth >= 1.4, `expected stronger border width in prefers-contrast: more, got ${borderWidth}`);

            await ctx.close();
            assert.deepEqual(pageErrors, [], `Unexpected desktop/ui page errors: ${pageErrors.join('; ')}`);
        } finally {
            await browser.close();
            await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        }
    });
});
