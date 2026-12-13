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
    MessageMutationResult,
    MessageRecord,
    MessageSearchHit,
    RuntimeEvent,
    RuntimeStatus,
    ThreemaRuntime,
} from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

class Slice3MockRuntime implements ThreemaRuntime {
    public conversations: ConversationSummary[] = [
        {
            chatId: 'contact:DOM11111',
            type: 'contact',
            identity: 'DOM11111',
            displayName: 'Alice',
            unreadCount: 1,
            firstUnreadMessageId: '7002',
            totalMessageCount: 2,
            pinned: false,
            archived: false,
            isTyping: true,
            lastMessagePreview: 'KNX Bus Planung',
            lastActivityAt: '2026-12-13T16:20:00.000Z',
        },
        {
            chatId: 'contact:BJO22222',
            type: 'contact',
            identity: 'BJO22222',
            displayName: 'Bob',
            unreadCount: 0,
            totalMessageCount: 1,
            pinned: false,
            archived: false,
            isTyping: false,
            lastMessagePreview: 'Proxmox Update',
            lastActivityAt: '2026-12-13T15:20:00.000Z',
        },
    ];

    public messagesByChat = new Map<string, MessageRecord[]>([
        [
            'contact:DOM11111',
            [
                {
                    id: '7001',
                    chatId: 'contact:DOM11111',
                    ordinal: 1,
                    kind: 'regular',
                    direction: 'outbound',
                    sender: { type: 'self', identity: 'ALEX0001', name: 'Alex' },
                    text: 'Alte Nachricht',
                    status: { createdAt: '2026-12-13T16:10:00.000Z', sentAt: '2026-12-13T16:10:01.000Z' },
                },
                {
                    id: '7002',
                    chatId: 'contact:DOM11111',
                    ordinal: 2,
                    kind: 'regular',
                    direction: 'inbound',
                    sender: { type: 'contact', identity: 'DOM11111', name: 'Alice' },
                    text: 'KNX Bus Planung mit DALI-2',
                    status: { createdAt: '2026-12-13T16:20:00.000Z' },
                },
            ],
        ],
        [
            'contact:BJO22222',
            [
                {
                    id: '8001',
                    chatId: 'contact:BJO22222',
                    ordinal: 1,
                    kind: 'regular',
                    direction: 'inbound',
                    sender: { type: 'contact', identity: 'BJO22222', name: 'Bob' },
                    text: 'Proxmox Backup läuft sauber',
                    status: { createdAt: '2026-12-13T15:20:00.000Z' },
                },
            ],
        ],
    ]);

    public typingCalls: { chatId: string; isTyping: boolean }[] = [];
    private readonly _listeners = new Set<(ev: RuntimeEvent) => void>();

    public getStatus(): RuntimeStatus {
        return { state: 'ready', connected: true, ready: true, pinsLoaded: true, pinCount: 4 };
    }
    public async listConversations(): Promise<ConversationSummary[]> {
        return [...this.conversations].sort((a, b) => Number(b.pinned) - Number(a.pinned));
    }
    public async getConversation(chatId: string): Promise<ConversationSummary | null> {
        return this.conversations.find((c) => c.chatId === chatId) ?? null;
    }
    public async getMessages(chatId: string, opts: { readonly before?: string; readonly limit: number }): Promise<MessageRecord[]> {
        const list = this.messagesByChat.get(chatId) ?? [];
        if (opts.before) return [];
        return list.slice(-opts.limit);
    }
    public async getMessagesAround(chatId: string, _messageId: string, limit = 40): Promise<MessageRecord[]> {
        return (this.messagesByChat.get(chatId) ?? []).slice(-limit);
    }
    public async sendTextMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: '9999' };
    }
    public async sendFileMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: '9998' };
    }
    public async setConversationPinned(chatId: string, pinned: boolean): Promise<MessageMutationResult> {
        const idx = this.conversations.findIndex((c) => c.chatId === chatId);
        if (idx < 0) return { ok: false, reason: 'conversation_not_found' };
        this.conversations[idx] = { ...this.conversations[idx]!, pinned, ...(pinned ? { archived: false } : {}) };
        return { ok: true };
    }
    public async setConversationArchived(chatId: string, archived: boolean): Promise<MessageMutationResult> {
        const idx = this.conversations.findIndex((c) => c.chatId === chatId);
        if (idx < 0) return { ok: false, reason: 'conversation_not_found' };
        this.conversations[idx] = { ...this.conversations[idx]!, archived, ...(archived ? { pinned: false } : {}) };
        return { ok: true };
    }
    public async clearConversation(chatId: string): Promise<MessageMutationResult> {
        if (!this.messagesByChat.has(chatId)) return { ok: false, reason: 'conversation_not_found' };
        this.messagesByChat.set(chatId, []);
        return { ok: true };
    }
    public async deleteConversation(chatId: string): Promise<MessageMutationResult> {
        const idx = this.conversations.findIndex((c) => c.chatId === chatId);
        if (idx < 0) return { ok: false, reason: 'conversation_not_found' };
        this.conversations.splice(idx, 1);
        this.messagesByChat.delete(chatId);
        return { ok: true };
    }
    public async sendTyping(chatId: string, isTyping: boolean): Promise<void> {
        this.typingCalls.push({ chatId, isTyping });
    }
    public async searchMessages(query: string): Promise<MessageSearchHit[]> {
        const q = query.toLowerCase();
        const hits: MessageSearchHit[] = [];
        for (const [chatId, msgs] of this.messagesByChat) {
            const conv = this.conversations.find((c) => c.chatId === chatId);
            for (const m of msgs) {
                if (m.text && m.text.toLowerCase().includes(q)) {
                    hits.push({
                        chatId,
                        chatName: conv?.displayName || chatId,
                        messageId: m.id,
                        senderName: m.sender.name,
                        text: m.text,
                        createdAt: m.status.createdAt,
                    });
                }
            }
        }
        return hits;
    }
    public async markRead(chatId: string): Promise<void> {
        const idx = this.conversations.findIndex((c) => c.chatId === chatId);
        if (idx >= 0) {
            this.conversations[idx] = { ...this.conversations[idx]!, unreadCount: 0, firstUnreadMessageId: undefined };
        }
    }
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
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-slice3-'));
    const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
    const webToken = 'webgui-token-slice3-secret';
    const assistToken = 'assist-token-slice3-secret';
    const auth = new AuthEngine({
        profile: 'alex',
        profileKind: 'personal',
        tokens: [
            { id: 'web', scope: 'webgui', tokenSha256Hex: sha256Hex(webToken) },
            { id: 'assist', scope: 'assist', tokenSha256Hex: sha256Hex(assistToken), readAllowlist: ['contact:DOM11111'] },
        ],
    });
    const runtime = new Slice3MockRuntime();
    const server = new ThreemaCoreServer({
        host: '127.0.0.1',
        port: 0,
        auth,
        meta,
        runtime,
        webDir: path.join(repoRoot, 'web'),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    return { tmpDir, meta, runtime, server, webToken, assistToken };
}

describe('Slice 3: Sidebar Actions, Typing Indicator, Archive, Full-Text Search & Unread Divider', () => {
    it('enforces webgui scope on pin/archive/clear/delete/typing/search and supports around cursor', async () => {
        const h = makeHarness();
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const webHdr = { authorization: `Bearer ${h.webToken}`, 'content-type': 'application/json' };
        const assistHdr = { authorization: `Bearer ${h.assistToken}`, 'content-type': 'application/json' };

        try {
            for (const [method, url, body] of [
                ['POST', '/v1/conversations/contact:DOM11111/pin', { pinned: true }],
                ['POST', '/v1/conversations/contact:DOM11111/archive', { archived: true }],
                ['POST', '/v1/conversations/contact:DOM11111/clear', {}],
                ['DELETE', '/v1/conversations/contact:DOM11111', undefined],
                ['POST', '/v1/conversations/contact:DOM11111/typing', { isTyping: true }],
                ['GET', '/v1/search?q=KNX', undefined],
            ] as const) {
                const res = await fetch(`${base}${url}`, {
                    method,
                    headers: assistHdr,
                    ...(body ? { body: JSON.stringify(body) } : {}),
                });
                assert.equal(res.status, 403, `Expected 403 for assist on ${method} ${url}`);
            }

            const searchRes = await fetch(`${base}/v1/search?q=DALI`, { headers: webHdr });
            assert.equal(searchRes.status, 200);
            const searchJson = await searchRes.json();
            assert.equal(searchJson.messages.length, 1);
            assert.equal(searchJson.messages[0].messageId, '7002');

            const aroundRes = await fetch(`${base}/v1/conversations/contact:DOM11111/messages?around=7002&limit=20`, { headers: webHdr });
            assert.equal(aroundRes.status, 200);
            assert.equal((await aroundRes.json()).messages.length, 2);

            assert.equal((await fetch(`${base}/v1/conversations/contact:DOM11111/pin`, { method: 'POST', headers: webHdr, body: JSON.stringify({ pinned: true }) })).status, 200);
            assert.equal((await fetch(`${base}/v1/conversations/contact:DOM11111/archive`, { method: 'POST', headers: webHdr, body: JSON.stringify({ archived: true }) })).status, 200);
            assert.equal((await fetch(`${base}/v1/conversations/contact:DOM11111/typing`, { method: 'POST', headers: webHdr, body: JSON.stringify({ isTyping: true }) })).status, 200);
            assert.equal((await fetch(`${base}/v1/conversations/contact:DOM11111/clear`, { method: 'POST', headers: webHdr })).status, 200);
            assert.equal((await fetch(`${base}/v1/conversations/contact:BJO22222`, { method: 'DELETE', headers: webHdr })).status, 200);
        } finally {
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });

    it('drives sidebar pin/archive/archive-view, typing indicator, unread divider, and full-text search in Chromium', async () => {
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
        const consoleErrors: string[] = [];

        try {
            const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
            page.on('pageerror', (err: Error) => pageErrors.push(err.message));
            page.on('console', (msg: { type: () => string; text: () => string }) => {
                if (msg.type() === 'error') consoleErrors.push(msg.text());
            });

            await page.goto(base, { waitUntil: 'networkidle' });
            await page.fill('#token-input', h.webToken);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row[data-chat-id="contact:DOM11111"]');
            consoleErrors.length = 0;

            // Typing indicator visible in sidebar row
            assert.equal(await page.locator('.chat-row[data-chat-id="contact:DOM11111"] .chat-row-preview.is-typing').textContent(), 'schreibt…');

            // Open Alice -> sees header typing indicator + unread divider before 7002
            await page.click('.chat-row[data-chat-id="contact:DOM11111"]');
            await page.waitForSelector('.unread-divider');
            assert.equal(await page.locator('#chat-header-typing').isVisible(), true);

            // Outgoing typing indicator sent when typing in composer
            await page.fill('#composer-input', 'Hallo');
            await page.waitForFunction(() => true);
            await new Promise((r) => setTimeout(r, 150));
            assert.ok(h.runtime.typingCalls.some((c) => c.chatId === 'contact:DOM11111' && c.isTyping === true));

            // Sidebar menu: Archive Bob -> shows bottom archive footer + Undo toast
            const bjoRow = page.locator('.chat-row[data-chat-id="contact:BJO22222"]');
            await bjoRow.hover();
            await bjoRow.locator('.chat-row-menu-btn').click();
            await page.waitForSelector('#chat-context-popover:popover-open');
            await page.click('#chat-context-items button[data-chat-action="archive"]');
            await page.waitForSelector('#archive-footer:not([hidden])');
            assert.equal((await page.locator('#archive-footer-label').textContent())?.trim(), '1 archivierter Chat');
            assert.equal(await page.locator('#app-toast-action:not([hidden])').textContent(), 'Rückgängig');

            // Clicking Undo in toast restores Bob immediately and hides archive footer
            await page.click('#app-toast-action');
            await page.waitForSelector('.chat-row[data-chat-id="contact:BJO22222"]');
            assert.equal(await page.locator('#archive-footer').isHidden(), true);

            // Archive Bob again -> footer hidden on Kontakte tab, shown on Chats tab
            await bjoRow.hover();
            await bjoRow.locator('.chat-row-menu-btn').click();
            await page.waitForSelector('#chat-context-popover:popover-open');
            await page.click('#chat-context-items button[data-chat-action="archive"]');
            await page.waitForSelector('#archive-footer:not([hidden])');

            await page.click('#tab-contacts');
            assert.equal(await page.locator('#archive-footer').isHidden(), true);
            await page.click('#tab-chats');
            assert.equal(await page.locator('#archive-footer').isVisible(), true);

            // Enter Archive view via bottom footer -> header switches to "Archivierte Chats", tabs hidden
            await page.click('#archive-footer-btn');
            await page.waitForSelector('#archive-back-btn:not([hidden])');
            assert.equal((await page.locator('#header-display-name').textContent())?.trim(), 'Archivierte Chats');
            assert.equal(await page.locator('#sidebar-tab-bar').isHidden(), true);
            await page.waitForSelector('.chat-row[data-chat-id="contact:BJO22222"]');

            // Back button returns to active chats with tabs restored
            await page.click('#archive-back-btn');
            await page.waitForSelector('#sidebar-tab-bar:not([hidden])');
            assert.equal(await page.locator('#archive-back-btn').isHidden(), true);
            assert.equal(await page.locator('#archive-footer').isVisible(), true);

            // Re-enter Archive view and unarchive last chat -> auto-closes Archive view
            await page.click('#archive-footer-btn');
            await page.waitForSelector('.chat-row[data-chat-id="contact:BJO22222"]');
            await bjoRow.hover();
            await bjoRow.locator('.chat-row-menu-btn').click();
            await page.waitForSelector('#chat-context-popover:popover-open');
            await page.click('#chat-context-items button[data-chat-action="archive"]');
            await page.waitForSelector('#sidebar-tab-bar:not([hidden])');
            assert.equal(await page.locator('#archive-back-btn').isHidden(), true);
            assert.equal(await page.locator('#archive-footer').isHidden(), true);
            await page.waitForSelector('.chat-row[data-chat-id="contact:BJO22222"]');

            // Full-text search for "DALI-2" -> shows hit -> clicking highlights message 7002
            await page.click('#search-toggle');
            await page.fill('#search-input', 'DALI-2');
            await page.waitForSelector('#search-results:not([hidden]) .search-hit-row[data-message-id="7002"]');
            await page.click('#search-results .search-hit-row[data-message-id="7002"]');
            await page.waitForSelector('.msg-row[data-message-id="7002"].is-highlighted');

            assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
            assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);
        } finally {
            await browser.close();
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });
});
