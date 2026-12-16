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
import type {
    ConversationSummary,
    MediaPayload,
    MessageRecord,
    RuntimeEvent,
    RuntimeStatus,
    ThreemaRuntime,
} from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';
// @ts-expect-error pure browser ESM module tested directly in Node
import { MAX_SHARE_TEXT_LENGTH, SHARE_STORAGE_KEY, extractIncomingShareFromLocation, mergeSharedTextIntoDraft, parseShareTargetParams } from '../web/share-target.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

class ShareMockRuntime implements ThreemaRuntime {
    public conversations: ConversationSummary[] = [
        {
            chatId: 'contact:ALICE001',
            type: 'contact',
            displayName: 'Alice Example',
            unreadCount: 0,
            totalMessageCount: 1,
            pinned: false,
            archived: false,
            isTyping: false,
            lastMessagePreview: 'Hi',
            lastActivityAt: '2026-12-15T18:00:00.000Z',
        },
        {
            chatId: 'group:uid:99',
            type: 'group',
            displayName: 'Alte Gruppe',
            unreadCount: 0,
            totalMessageCount: 1,
            pinned: false,
            archived: false,
            isLeft: true,
            isTyping: false,
            lastMessagePreview: 'Verlassen',
            lastActivityAt: '2026-12-15T17:00:00.000Z',
        },
    ];

    public messagesByChat: Record<string, MessageRecord[]> = {
        'contact:ALICE001': [
            {
                id: '1001',
                chatId: 'contact:ALICE001',
                ordinal: 1,
                kind: 'regular',
                direction: 'inbound',
                sender: { type: 'contact', identity: 'ALICE001', name: 'Alice Example' },
                text: 'Hi',
                status: { createdAt: '2026-12-15T18:00:00.000Z' },
            },
        ],
        'group:uid:99': [
            {
                id: '2001',
                chatId: 'group:uid:99',
                ordinal: 1,
                kind: 'status',
                direction: 'inbound',
                sender: { type: 'system', name: 'System' },
                text: 'Du hast die Gruppe verlassen',
                status: { createdAt: '2026-12-15T17:00:00.000Z' },
            },
        ],
    };

    private _nextId = 3000;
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
        if (opts.before) return [];
        return (this.messagesByChat[chatId] ?? []).slice(-opts.limit);
    }
    public async sendTextMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: String(++this._nextId) };
    }
    public async sendFileMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: String(++this._nextId) };
    }
    public async markRead(): Promise<void> {}
    public async getMedia(): Promise<MediaPayload | null> {
        return null;
    }
    public onEvent(listener: (ev: RuntimeEvent) => void): () => void {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }
    public async close(): Promise<void> {
        this._listeners.clear();
    }
}

function makeHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-share-target-'));
    const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
    const webToken = 'webgui-token-share-secret';
    const auth = new AuthEngine({
        profile: 'alex',
        profileKind: 'personal',
        tokens: [{ id: 'web', scope: 'webgui', tokenSha256Hex: sha256Hex(webToken) }],
    });
    const runtime = new ShareMockRuntime();
    const server = new ThreemaCoreServer({
        host: '127.0.0.1',
        port: 0,
        auth,
        meta,
        runtime,
        webDir: path.join(repoRoot, 'web'),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    return { tmpDir, meta, runtime, server, webToken };
}

describe('PWA Web Share Target (Android Links & Text)', () => {
    it('parses and deduplicates Android ACTION_SEND title/text/url combinations cleanly', () => {
        // Android Chrome/Firefox style: title + URL inside text, empty url
        const p1 = parseShareTargetParams('?title=ComputerBase&text=https%3A%2F%2Fcomputerbase.de%2Fnews');
        assert.equal(p1?.composedText, 'ComputerBase\nhttps://computerbase.de/news');

        // Explicit title + url
        const p2 = parseShareTargetParams('?title=Gemini+App&url=https%3A%2F%2Fblog.google%2Fai');
        assert.equal(p2?.composedText, 'Gemini App\nhttps://blog.google/ai');

        // Duplicate URL already in text -> not repeated
        const p3 = parseShareTargetParams(
            '?title=Artikel&text=Schau+mal+https%3A%2F%2Fexample.org%2Fa&url=https%3A%2F%2Fexample.org%2Fa',
        );
        assert.equal(p3?.composedText, 'Artikel\nSchau mal https://example.org/a');

        // Title already inside text -> not repeated
        const p4 = parseShareTargetParams('?title=Breaking&text=Breaking%3A+News+https%3A%2F%2Fexample.org');
        assert.equal(p4?.composedText, 'Breaking: News https://example.org');

        // Title identical to url -> not repeated
        const p5 = parseShareTargetParams('?title=https%3A%2F%2Fexample.org&url=https%3A%2F%2Fexample.org');
        assert.equal(p5?.composedText, 'https://example.org');

        // Empty / whitespace only -> null
        assert.equal(parseShareTargetParams('?title=%20&text=&url='), null);

        // Path scoping: only /share and /share/ activate
        assert.equal(extractIncomingShareFromLocation({ pathname: '/', search: '?url=https://example.org' }), null);
        assert.equal(
            extractIncomingShareFromLocation({ pathname: '/share', search: '?url=https://example.org' })?.composedText,
            'https://example.org',
        );
        assert.equal(
            extractIncomingShareFromLocation({ pathname: '/share/', search: '?text=Hallo' })?.composedText,
            'Hallo',
        );

        // Length cap
        const huge = 'x'.repeat(MAX_SHARE_TEXT_LENGTH + 500);
        const capped = parseShareTargetParams(new URLSearchParams({ text: huge }));
        assert.equal(capped?.composedText.length, MAX_SHARE_TEXT_LENGTH);

        // Draft merging never clobbers existing drafts
        assert.equal(mergeSharedTextIntoDraft('', 'https://example.org'), 'https://example.org');
        assert.equal(mergeSharedTextIntoDraft('Vorher:', 'https://example.org'), 'Vorher:\nhttps://example.org');
        assert.equal(mergeSharedTextIntoDraft('Vorher:\n', 'https://example.org'), 'Vorher:\nhttps://example.org');
    });

    it('exposes share_target in manifest.webmanifest and serves /share for cross-site WebAPK navigations', async () => {
        const h = makeHarness();
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;

        try {
            const manifestRes = await fetch(`${base}/manifest.webmanifest`);
            assert.equal(manifestRes.status, 200);
            const manifest = (await manifestRes.json()) as {
                share_target?: {
                    action?: string;
                    method?: string;
                    params?: { title?: string; text?: string; url?: string };
                };
            };
            assert.deepEqual(manifest.share_target, {
                action: '/share',
                method: 'GET',
                enctype: 'application/x-www-form-urlencoded',
                params: { title: 'title', text: 'text', url: 'url' },
            });

            // Cross-site top-level navigate to /share (Android WebAPK intent launch) must succeed.
            // Use node:http directly because undici fetch() overwrites forbidden Sec-Fetch-* headers.
            const shareRes = await new Promise<{ status: number; contentType: string; body: string }>((resolve, reject) => {
                const req = http.request(
                    `${base}/share?title=Test&url=https%3A%2F%2Fexample.org`,
                    {
                        method: 'GET',
                        headers: {
                            'sec-fetch-site': 'cross-site',
                            'sec-fetch-mode': 'navigate',
                            'sec-fetch-dest': 'document',
                        },
                    },
                    (res) => {
                        const chunks: Buffer[] = [];
                        res.on('data', (c: Buffer) => chunks.push(c));
                        res.on('end', () =>
                            resolve({
                                status: res.statusCode ?? 0,
                                contentType: String(res.headers['content-type'] ?? ''),
                                body: Buffer.concat(chunks).toString('utf8'),
                            }),
                        );
                    },
                );
                req.on('error', reject);
                req.end();
            });
            assert.equal(shareRes.status, 200);
            assert.match(shareRes.contentType, /^text\/html/);
            assert.match(shareRes.body, /id="share-target-banner"/);

            const modRes = await fetch(`${base}/share-target.js`);
            assert.equal(modRes.status, 200);
            assert.equal(modRes.headers.get('content-type'), 'application/javascript; charset=utf-8');
        } finally {
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });

    it('preserves incoming /share payload across login, blocks read-only chats, cleans tracking params, and fills chosen chat composer in Chromium', async () => {
        const pwPath =
            process.env.PLAYWRIGHT_CORE ||
            path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
        if (!fs.existsSync(pwPath)) return;
        const { chromium } = require(pwPath);

        const h = makeHarness();
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const browser = await chromium.launch({ headless: true });
        const pageErrors: string[] = [];

        try {
            const context = await browser.newContext({ viewport: { width: 412, height: 915 } });
            const page = await context.newPage();
            page.on('pageerror', (err: Error) => pageErrors.push(err.message));

            // 1. Launch /share directly (like Android WebAPK share intent) before login
            const shareUrl = `${base}/share?title=${encodeURIComponent('Gemini App')}&url=${encodeURIComponent(
                'https://blog.google/innovation/?utm_source=android&utm_medium=share',
            )}`;
            await page.goto(shareUrl, { waitUntil: 'networkidle' });

            // URL is cleaned to / immediately so a reload won't replay the share
            assert.equal(new URL(page.url()).pathname, '/');
            assert.equal(new URL(page.url()).search, '');

            // Log in -> pending share survives auth in sessionStorage
            await page.fill('#token-input', h.webToken);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row[data-chat-id="contact:ALICE001"]');

            // Share banner is visible with preview
            assert.equal(await page.locator('#share-target-banner').isHidden(), false);
            const previewText = (await page.locator('#share-target-preview').textContent()) || '';
            assert.match(previewText, /Gemini App/);
            assert.match(previewText, /blog\.google/);

            // 2. Clicking a read-only (left) group stays on chat picker and does NOT consume the share
            await page.click('.chat-row[data-chat-id="group:uid:99"]');
            assert.equal(await page.locator('#share-target-banner').isHidden(), false);
            assert.equal(await page.locator('#app-view.has-open-chat').count(), 0);

            // 3. Clicking a writable chat consumes the share, cleans tracking params, and fills composer
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:ALICE001"]');
            assert.equal(await page.locator('#share-target-banner').isHidden(), true);
            assert.equal(
                await page.inputValue('#composer-input'),
                'Gemini App\nhttps://blog.google/innovation/',
            );
            assert.equal(await page.locator('#send-btn').isDisabled(), false);
            const remainingStorage = await page.evaluate((k: string) => sessionStorage.getItem(k), SHARE_STORAGE_KEY);
            assert.equal(remainingStorage, null);

            // 4. Cancel button clears pending share cleanly
            await page.goto(`${base}/share?text=${encodeURIComponent('Nur ein Test')}`, { waitUntil: 'networkidle' });
            await page.waitForSelector('#share-target-banner:not([hidden])');
            await page.click('#share-target-cancel');
            assert.equal(await page.locator('#share-target-banner').isHidden(), true);

            assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
        } finally {
            await browser.close();
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });
});
