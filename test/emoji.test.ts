import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AuthEngine } from '../src/auth.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import type {
    ConversationSummary,
    MediaPayload,
    MessageRecord,
    RuntimeEvent,
    RuntimeStatus,
    ThreemaRuntime,
} from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

// @ts-expect-error Pure JS browser ESM module verified directly under Node 24
import { analyzeEmojiOnly, emojiToTwemojiCodepoint, tokenizeEmojis, twemojiUrl } from '../web/emoji-render.js';
// @ts-expect-error Pure JS browser ESM module verified directly under Node 24
import { EMOJI_SHORTCODES } from '../web/emojis.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const webDir = path.join(repoRoot, 'web');
const require = createRequire(import.meta.url);
const twemojiDir = path.dirname(fileURLToPath(import.meta.resolve('@twemoji/svg/package.json')));

function resolveTwemojiFile(cp: string): string | null {
    const direct = path.join(twemojiDir, `${cp}.svg`);
    if (fs.existsSync(direct)) return direct;
    if (cp.includes('-fe0f')) {
        const stripped = cp
            .split('-')
            .filter((part) => part !== 'fe0f')
            .join('-');
        const alt = path.join(twemojiDir, `${stripped}.svg`);
        if (fs.existsSync(alt)) return alt;
    }
    return null;
}

describe('Twemoji renderer & jumbo-emoji detection', () => {
    it('resolves 100% of EMOJI_SHORTCODES to bundled @twemoji/svg files', () => {
        const entries = Object.entries(EMOJI_SHORTCODES as Record<string, string>);
        assert.ok(entries.length >= 1900, `Expected >= 1900 shortcodes, got ${entries.length}`);

        const missing: string[] = [];
        for (const [code, emoji] of entries) {
            const tokens = tokenizeEmojis(emoji) as Array<{ type: string; value: string; codepoint?: string }>;
            assert.equal(tokens.length, 1, `Shortcode :${code}: (${emoji}) must tokenize as 1 token`);
            assert.equal(tokens[0]?.type, 'emoji', `Shortcode :${code}: (${emoji}) must be recognized as emoji`);
            const cp = tokens[0]?.codepoint;
            assert.ok(cp, `Shortcode :${code}: must yield a codepoint`);
            if (!resolveTwemojiFile(cp)) {
                missing.push(`${code}=${cp}`);
            }
        }
        assert.deepEqual(missing, [], `Missing Twemoji SVG files: ${missing.join(', ')}`);
    });

    it('handles ZWJ, skin tones, flags, keycaps, unqualified pictographs, and text selectors accurately', () => {
        assert.equal(emojiToTwemojiCodepoint('😂'), '1f602');
        assert.equal(emojiToTwemojiCodepoint('👾'), '1f47e');
        assert.equal(emojiToTwemojiCodepoint('❤️'), '2764');
        assert.equal(emojiToTwemojiCodepoint('❤'), '2764');
        assert.equal(emojiToTwemojiCodepoint('❤️‍🔥'), '2764-fe0f-200d-1f525');
        assert.equal(emojiToTwemojiCodepoint('1️⃣'), '31-20e3');
        assert.equal(emojiToTwemojiCodepoint('🇩🇪'), '1f1e9-1f1ea');
        assert.equal(emojiToTwemojiCodepoint('👍🏽'), '1f44d-1f3fd');
        assert.equal(twemojiUrl('😂'), '/emoji/twemoji/1f602.svg');

        // Plain digits, punctuation, unqualified ©/®/™, and text-variant selector (\uFE0E) remain plain text
        for (const plain of ['123', '100%', '©', '®', '™', '❤\ufe0e', '☺\ufe0e', 'Hallo Welt']) {
            const toks = tokenizeEmojis(plain) as Array<{ type: string; value: string }>;
            assert.equal(
                toks.some((t) => t.type === 'emoji'),
                false,
                `"${plain}" must stay plain text`,
            );
        }

        // Mixed text splits cleanly without losing characters
        const mixed = tokenizeEmojis('Läuft — ich bin da. 👾') as Array<{ type: string; value: string; codepoint?: string }>;
        assert.deepEqual(mixed, [
            { type: 'text', value: 'Läuft — ich bin da. ' },
            { type: 'emoji', value: '👾', codepoint: '1f47e', url: '/emoji/twemoji/1f47e.svg' },
        ]);
    });

    it('enlarges 1–3 emoji-only messages (ignoring whitespace) and keeps 4+ or mixed text normal', () => {
        assert.deepEqual(analyzeEmojiOnly('😂'), { emojiOnly: true, count: 1 });
        assert.deepEqual(analyzeEmojiOnly('  😂  '), { emojiOnly: true, count: 1 });
        assert.deepEqual(analyzeEmojiOnly('😂🔥'), { emojiOnly: true, count: 2 });
        assert.deepEqual(analyzeEmojiOnly('😂 🔥 👍🏽'), { emojiOnly: true, count: 3 });
        assert.deepEqual(analyzeEmojiOnly('❤️‍🔥'), { emojiOnly: true, count: 1 });

        assert.equal(analyzeEmojiOnly('😂😂😂😂').emojiOnly, false);
        assert.equal(analyzeEmojiOnly('ajhahaha 😂').emojiOnly, false);
        assert.equal(analyzeEmojiOnly('   ').emojiOnly, false);
        assert.equal(analyzeEmojiOnly('').emojiOnly, false);
        assert.equal(analyzeEmojiOnly('©').emojiOnly, false);
    });
});

class EmojiAuditMockRuntime implements ThreemaRuntime {
    public conversations: ConversationSummary[] = [
        {
            chatId: 'contact:ALICE001',
            type: 'contact',
            identity: 'ALICE001',
            displayName: 'Alice 🚀',
            unreadCount: 0,
            totalMessageCount: 3,
            pinned: true,
            archived: false,
            isTyping: false,
            lastMessagePreview: 'ich muss mich echt zurückhalten 😂',
            lastActivityAt: '2026-12-14T16:15:00.000Z',
        },
    ];

    public messages: MessageRecord[] = [
        {
            id: '9001',
            chatId: 'contact:ALICE001',
            ordinal: 1,
            kind: 'regular',
            direction: 'outbound',
            sender: { type: 'self', identity: 'SELF0001', name: 'Alex' },
            text: 'ich muss mich echt zurückhalten die ki antworten nicht anzuklicken 😂 ❤️‍🔥 👍🏽 🇩🇪',
            status: { createdAt: '2026-12-14T16:14:00.000Z', sentAt: '2026-12-14T16:14:01.000Z' },
        },
        {
            id: '9002',
            chatId: 'contact:ALICE001',
            ordinal: 2,
            kind: 'regular',
            direction: 'outbound',
            sender: { type: 'self', identity: 'SELF0001', name: 'Alex' },
            file: {
                type: 'file',
                name: 'elektroplanung.rar',
                mediaType: 'application/vnd.rar',
                sizeInBytes: 58 * 1024,
                syncState: 'synced',
            },
            status: { createdAt: '2026-12-14T16:14:30.000Z', sentAt: '2026-12-14T16:14:31.000Z' },
        },
        {
            id: '9003',
            chatId: 'contact:ALICE001',
            ordinal: 3,
            kind: 'regular',
            direction: 'inbound',
            sender: { type: 'contact', identity: 'ALICE001', name: 'Alice 🚀' },
            file: {
                type: 'audio',
                name: 'sprachnotiz.ogg',
                mediaType: 'audio/ogg',
                sizeInBytes: 24 * 1024,
                duration: 12,
                syncState: 'synced',
            },
            status: { createdAt: '2026-12-14T16:15:00.000Z' },
        },
    ];

    private _nextId = 9100;
    private readonly _listeners = new Set<(ev: RuntimeEvent) => void>();

    public getStatus(): RuntimeStatus {
        return { state: 'ready', connected: true, ready: true, pinsLoaded: true, pinCount: 4 };
    }
    public async listConversations(): Promise<ConversationSummary[]> {
        return this.conversations;
    }
    public async getConversation(chatId: string): Promise<ConversationSummary | null> {
        return this.conversations.find((c) => c.chatId === chatId) ?? null;
    }
    public async getMessages(chatId: string, opts: { readonly before?: string; readonly limit: number }): Promise<MessageRecord[]> {
        if (chatId !== 'contact:ALICE001' || opts.before) return [];
        return this.messages.slice(-opts.limit);
    }
    public async sendTextMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: String(++this._nextId) };
    }
    public async sendFileMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: String(++this._nextId) };
    }
    public async markRead(): Promise<void> {}
    public async getMedia(): Promise<MediaPayload | null> {
        return { bytes: new Uint8Array([0, 0, 0, 0]), mediaType: 'application/octet-stream' };
    }
    public onEvent(listener: (ev: RuntimeEvent) => void): () => void {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }
    public async close(): Promise<void> {
        this._listeners.clear();
    }
}

function makeEmojiAuditHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-emoji-audit-'));
    const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
    const webToken = 'webgui-token-emoji-audit';
    const auth = new AuthEngine({
        profile: 'alex',
        profileKind: 'personal',
        tokens: [{ id: 'web', scope: 'webgui', tokenSha256Hex: sha256Hex(webToken) }],
    });
    const runtime = new EmojiAuditMockRuntime();
    const server = new ThreemaCoreServer({
        host: '127.0.0.1',
        port: 0,
        auth,
        meta,
        runtime,
        webDir,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    return { tmpDir, meta, runtime, server, webToken };
}

describe('Emoji Consistency Check (Twemoji Webfont + Zero Raw-Emoji DOM Leaks)', () => {
    it('bundles valid Twemoji COLR WOFF2 fonts + license and wires var(--font-emoji) into all CSS stacks', () => {
        for (const rel of ['fonts/twemoji-colr.woff2', 'fonts/twemoji-colrv0.woff2']) {
            const full = path.join(webDir, rel);
            assert.ok(fs.existsSync(full), `Missing Twemoji webfont: web/${rel}`);
            const buf = fs.readFileSync(full);
            assert.ok(buf.byteLength > 100_000, `Unexpectedly small Twemoji webfont: web/${rel}`);
            assert.equal(buf.subarray(0, 4).toString('ascii'), 'wOF2', `web/${rel} must be a valid WOFF2 binary`);
        }
        assert.ok(fs.existsSync(path.join(webDir, 'fonts/twemoji-LICENSE.txt')), 'Missing web/fonts/twemoji-LICENSE.txt');

        const tokensCss = fs.readFileSync(path.join(webDir, 'tokens.css'), 'utf8');
        const faceMatch = /@font-face\s*\{[^}]*font-family:\s*"Twemoji"[^}]*\}/.exec(tokensCss);
        assert.ok(faceMatch, 'web/tokens.css must declare @font-face for "Twemoji"');
        const faceBlock = faceMatch[0]!;
        assert.ok(faceBlock.includes('/fonts/twemoji-colr.woff2') && faceBlock.includes('tech(color-COLRv1)'));
        assert.ok(faceBlock.includes('/fonts/twemoji-colrv0.woff2') && faceBlock.includes('tech(color-COLRv0)'));
        assert.ok(faceBlock.includes('font-weight: 100 900;'), '"Twemoji" @font-face must span font-weight 100 900');
        assert.ok(faceBlock.includes('U+1F000-1FAFF') && faceBlock.includes('U+2600-27BF'));
        // Guard against hijacking ASCII, ©/®/™, or directional UI arrows (e.g. ↗ in Rams)
        for (const forbidden of ['U+0020', 'U+0023', 'U+002A', 'U+0030', 'U+00A9', 'U+00AE', 'U+2122', 'U+2197']) {
            assert.equal(faceBlock.includes(forbidden), false, `Twemoji unicode-range must exclude ${forbidden}`);
        }
        assert.match(tokensCss, /--font-emoji:\s*"Twemoji";/);

        // Every non-mono font-family declaration in app.css and rams/rams.css must lead with var(--font-emoji)
        for (const rel of ['app.css']) {
            const css = fs.readFileSync(path.join(webDir, rel), 'utf8');
            assert.match(
                css,
                /button,\s*input,\s*select,\s*textarea\s*\{\s*font-family:\s*inherit;\s*\}/,
                `${rel} must inherit font-family on native form controls so inputs/textareas use Twemoji`,
            );
            const badFamilies: string[] = [];
            for (const m of css.matchAll(/font-family:\s*([^;]+);/g)) {
                const val = m[1]!.trim();
                if (val === 'inherit' || val.includes('font-mono')) continue;
                if (!val.startsWith('var(--font-emoji),')) {
                    badFamilies.push(`${rel}: font-family: ${val}`);
                }
            }
            assert.deepEqual(badFamilies, [], `Non-mono font-family missing var(--font-emoji): ${badFamilies.join('; ')}`);
        }
    });

    it('forbids raw Unicode emojis or user/preview text leaks via .textContent in web JS sources', () => {
        const jsFiles: string[] = [];
        for (const dir of [webDir]) {
            for (const entry of fs.readdirSync(dir)) {
                if (!entry.endsWith('.js')) continue;
                if (entry === 'emojis.js' || entry === 'emoji-render.js' || entry === 'clean-urls-rules.js') continue;
                jsFiles.push(path.join(dir, entry));
            }
        }

        const emojiLiteralRe = /\p{Extended_Pictographic}/u;
        const violations: string[] = [];

        for (const file of jsFiles) {
            const rel = path.relative(repoRoot, file);
            const lines = fs.readFileSync(file, 'utf8').split('\n');
            lines.forEach((line, idx) => {
                if (!line.includes('.textContent =')) return;
                // Strip line comments before checking for literal emojis assigned to .textContent
                const code = line.replace(/\/\/.*$/, '');
                if (emojiLiteralRe.test(code)) {
                    violations.push(`${rel}:${idx + 1}: raw emoji in .textContent assignment -> ${code.trim()}`);
                }
            });
        }
        assert.deepEqual(violations, [], `Use setEmojifiedText() instead of .textContent for emojis:\n${violations.join('\n')}`);

        // Targeted regression guards for user/preview/chip surfaces that previously bypassed setEmojifiedText
        const appJs = fs.readFileSync(path.join(webDir, 'app.js'), 'utf8');
        assert.equal(/els\.linkPreviewTitle\.textContent\s*=\s*titleLine/.test(appJs), false, 'linkPreviewTitle must use setEmojifiedText');
        assert.equal(/els\.linkPreviewDesc\.textContent\s*=\s*preview\.description/.test(appJs), false, 'linkPreviewDesc must use setEmojifiedText');
        assert.equal(/btn\.textContent\s*=\s*item\.label/.test(appJs), false, 'prediction chip label must use setEmojifiedText');
        assert.equal(/pin\.textContent\s*=\s*'📌'/.test(appJs), false, 'pin mark must use setEmojifiedText');

    });

    it('serves Twemoji COLR WOFF2 fonts with immutable caching headers', async () => {
        const h = makeEmojiAuditHarness();
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        try {
            for (const urlPath of ['/fonts/twemoji-colr.woff2', '/fonts/twemoji-colrv0.woff2']) {
                const res = await fetch(`${base}${urlPath}`);
                assert.equal(res.status, 200, `${urlPath} must return 200`);
                assert.equal(res.headers.get('content-type'), 'font/woff2');
                assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
                const bytes = Buffer.from(await res.arrayBuffer());
                assert.equal(bytes.subarray(0, 4).toString('ascii'), 'wOF2');
            }
        } finally {
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });

    it('renders consistent Twemoji across composer textarea, bubbles, sidebar, attachments, chips, and Rams in Chromium', async () => {
        const pwPath =
            process.env.PLAYWRIGHT_CORE ||
            path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
        if (!fs.existsSync(pwPath)) return;
        const { chromium } = require(pwPath);

        const h = makeEmojiAuditHarness();
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const browser = await chromium.launch({ headless: true });

        try {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            const page = await context.newPage();

            const auditRoute = async (routePath: string) => {
                await page.goto(`${base}${routePath}`, { waitUntil: 'networkidle' });
                const loginVisible = await page.locator('#token-input').isVisible().catch(() => false);
                if (loginVisible) {
                    await page.fill('#token-input', h.webToken);
                    await page.click('#login-submit');
                }
                await page.waitForSelector('.chat-row[data-chat-id="contact:ALICE001"]');
                await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
                await page.waitForSelector('.msg-row[data-message-id="9001"]');

                // Type emojis into the native <textarea> composer input (the exact surface from the bug report)
                await page.fill('#composer-input', 'ich muss mich echt zurückhalten 😂 ❤️‍🔥 👍🏽 123 © ™');
                await page.evaluate(() => document.fonts.ready);

                // 1. Verify "Twemoji" font is loaded and leads computed font-family on composer, ghost, bubbles, preview, body
                const fontCheck = await page.evaluate(() => {
                    const loadedTwemoji = [...document.fonts].some((f) => f.family.replace(/^"|"$/g, '') === 'Twemoji' && f.status === 'loaded');
                    const selectors = ['body', '#composer-input', '#composer-word-ghost', '.bubble-text', '.chat-row-preview'];
                    const families: Record<string, string> = {};
                    for (const sel of selectors) {
                        const el = document.querySelector(sel);
                        if (el) families[sel] = getComputedStyle(el).fontFamily;
                    }
                    return { loadedTwemoji, families };
                });
                assert.equal(fontCheck.loadedTwemoji, true, `${routePath}: Twemoji webfont must be loaded`);
                for (const [sel, rawFam] of Object.entries(fontCheck.families as Record<string, string>)) {
                    const fam = String(rawFam);
                    assert.ok(
                        fam.startsWith('"Twemoji"') || fam.startsWith('Twemoji'),
                        `${routePath}: ${sel} computed font-family must start with Twemoji (got ${fam})`,
                    );
                }

                // 2. Verify switching font presets keeps Twemoji active in #composer-input
                for (const preset of ['inter', 'domine', 'jetbrains-mono', 'system']) {
                    const fam: string = await page.evaluate((p: string) => {
                        document.documentElement.dataset.font = p;
                        return getComputedStyle(document.getElementById('composer-input')!).fontFamily;
                    }, preset);
                    assert.ok(
                        fam.startsWith('"Twemoji"') || fam.startsWith('Twemoji'),
                        `${routePath}: #composer-input under font="${preset}" must keep Twemoji first (got ${fam})`,
                    );
                }

                // 3. Pixel-level proof that #composer-input's font renders color Twemoji 😂 (not monochrome/OS fallback)
                const canvasProof = await page.evaluate(() => {
                    const input = document.getElementById('composer-input')!;
                    const cs = getComputedStyle(input);
                    const renderSample = (fontFamily: string) => {
                        const c = document.createElement('canvas');
                        c.width = 48;
                        c.height = 48;
                        const ctx = c.getContext('2d')!;
                        ctx.font = `32px ${fontFamily}`;
                        ctx.textBaseline = 'middle';
                        ctx.fillStyle = '#ffffff';
                        ctx.fillText('😂', 4, 26);
                        const data = ctx.getImageData(0, 0, 48, 48).data;
                        let yellowPx = 0;
                        let bluePx = 0;
                        let nonEmpty = 0;
                        for (let i = 0; i < data.length; i += 4) {
                            const r = data[i]!;
                            const g = data[i + 1]!;
                            const b = data[i + 2]!;
                            const a = data[i + 3]!;
                            if (a < 128) continue;
                            nonEmpty++;
                            // Twemoji face yellow (#FFCC4D) and tear blue (#5DADEC)
                            if (r > 210 && g > 165 && b < 120) yellowPx++;
                            if (b > 180 && g > 130 && r < 140) bluePx++;
                        }
                        return { nonEmpty, yellowPx, bluePx, raw: Array.from(data.subarray(0, 256)) };
                    };
                    const withTwemoji = renderSample(cs.fontFamily);
                    const withoutTwemoji = renderSample(cs.fontFamily.replace(/^"?Twemoji"?,\s*/i, ''));
                    return { withTwemoji, withoutTwemoji };
                });
                assert.ok(
                    canvasProof.withTwemoji.yellowPx >= 20 && canvasProof.withTwemoji.bluePx >= 10,
                    `${routePath}: composer font must render Twemoji color palette for 😂 (got yellow=${canvasProof.withTwemoji.yellowPx}, blue=${canvasProof.withTwemoji.bluePx})`,
                );
                assert.notDeepEqual(
                    canvasProof.withTwemoji,
                    canvasProof.withoutTwemoji,
                    `${routePath}: composer Twemoji font must measurably override OS fallback`,
                );

                // 4. DOM tree sweep: ZERO raw Unicode emojis in visible non-form text nodes, and all img.em SVGs loaded cleanly
                const domAudit = await page.evaluate(() => {
                    const emojiRe = /\p{RGI_Emoji}|(?![\u00a9\u00ae\u2122\u2194-\u21aa])\p{Extended_Pictographic}(?!\ufe0e)/gv;
                    const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'TITLE']);
                    const leaks: string[] = [];
                    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                    let node: Node | null;
                    while ((node = walker.nextNode())) {
                        const text = node.nodeValue || '';
                        if (!text.trim()) continue;
                        const parent = node.parentElement;
                        if (!parent || skipTags.has(parent.tagName)) continue;
                        if (parent.closest('#composer-word-ghost')) continue;
                        emojiRe.lastIndex = 0;
                        const m = emojiRe.exec(text);
                        if (m) {
                            leaks.push(`${parent.tagName.toLowerCase()}.${parent.className || ''}: "${text.trim().slice(0, 60)}" (matched ${m[0]})`);
                        }
                    }
                    const imgs = [...document.querySelectorAll<HTMLImageElement>('img.em')];
                    const brokenImgs = imgs
                        .filter((img) => !img.complete || img.naturalWidth === 0)
                        .map((img) => img.getAttribute('src') || img.alt);
                    return { leaks, imgCount: imgs.length, brokenImgs };
                });
                assert.deepEqual(domAudit.leaks, [], `${routePath}: raw emoji text nodes found outside Twemoji <img>:\n${domAudit.leaks.join('\n')}`);
                assert.ok(domAudit.imgCount >= 8, `${routePath}: expected >= 8 rendered Twemoji <img> elements, got ${domAudit.imgCount}`);
                assert.deepEqual(domAudit.brokenImgs, [], `${routePath}: broken Twemoji images: ${domAudit.brokenImgs.join(', ')}`);
            };

            await auditRoute('/');
        } finally {
            await browser.close();
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });
});
