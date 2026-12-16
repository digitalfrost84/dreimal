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
    ForwardMessageResult,
    MediaPayload,
    MessageMutationResult,
    MessageRecord,
    RuntimeEvent,
    RuntimeStatus,
    ThreemaRuntime,
    ToggleReactionResult,
} from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

class Slice1MockRuntime implements ThreemaRuntime {
    public conversations: ConversationSummary[] = [
        {
            chatId: 'contact:DOM11111',
            type: 'contact',
            identity: 'DOM11111',
            displayName: 'Alice',
            unreadCount: 0,
            totalMessageCount: 2,
            pinned: false,
            archived: false,
            isTyping: false,
            lastMessagePreview: 'Hi!',
            lastActivityAt: '2026-12-13T16:00:00.000Z',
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
            lastMessagePreview: 'Servus',
            lastActivityAt: '2026-12-13T15:00:00.000Z',
        },
    ];

    public messagesByChat = new Map<string, MessageRecord[]>([
        [
            'contact:DOM11111',
            [
                {
                    id: '1001',
                    chatId: 'contact:DOM11111',
                    ordinal: 1,
                    kind: 'regular',
                    direction: 'inbound',
                    sender: { type: 'contact', identity: 'DOM11111', name: 'Alice' },
                    text: 'Hallo Alex, wie geht es?',
                    status: {
                        createdAt: '2026-12-13T15:59:00.000Z',
                        receivedAt: '2026-12-13T15:59:01.000Z',
                    },
                    reactions: [
                        {
                            emoji: '🔥',
                            count: 1,
                            byMe: false,
                            senders: [{ identity: 'DOM11111', name: 'Alice', at: '2026-12-13T15:59:10.000Z' }],
                        },
                    ],
                },
                {
                    id: '1002',
                    chatId: 'contact:DOM11111',
                    ordinal: 2,
                    kind: 'regular',
                    direction: 'outbound',
                    sender: { type: 'self', identity: 'ALEX0001', name: 'Alex' },
                    text: 'Alles bestens!',
                    status: {
                        createdAt: '2026-12-13T16:00:00.000Z',
                        sentAt: '2026-12-13T16:00:01.000Z',
                        deliveredAt: '2026-12-13T16:00:02.000Z',
                        readAt: '2026-12-13T16:00:05.000Z',
                    },
                },
            ],
        ],
        [
            'contact:BJO22222',
            [
                {
                    id: '2001',
                    chatId: 'contact:BJO22222',
                    ordinal: 1,
                    kind: 'regular',
                    direction: 'inbound',
                    sender: { type: 'contact', identity: 'BJO22222', name: 'Bob' },
                    text: 'Servus',
                    status: { createdAt: '2026-12-13T15:00:00.000Z' },
                },
            ],
        ],
    ]);

    public sentTexts: { chatId: string; text: string; quoteMessageId?: string }[] = [];
    public forwardedCalls: { fromChatId: string; messageId: string; targetChatIds: readonly string[] }[] = [];
    public hangReaction = false;
    private readonly _listeners = new Set<(ev: RuntimeEvent) => void>();
    private _nextId = 3000;

    public emit(ev: RuntimeEvent): void {
        for (const fn of this._listeners) fn(ev);
    }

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
        const list = this.messagesByChat.get(chatId) ?? [];
        if (opts.before) {
            const idx = list.findIndex((m) => m.id === opts.before);
            return idx >= 0 ? list.slice(Math.max(0, idx - opts.limit), idx) : [];
        }
        return list.slice(-opts.limit);
    }

    public async sendTextMessage(
        chatId: string,
        input: { readonly text: string; readonly quoteMessageId?: string },
    ): Promise<{ readonly threemaMsgId: string }> {
        this.sentTexts.push({ chatId, text: input.text, quoteMessageId: input.quoteMessageId });
        const list = this.messagesByChat.get(chatId) ?? [];
        const id = String(++this._nextId);
        const quoted = input.quoteMessageId ? list.find((m) => m.id === input.quoteMessageId) : undefined;
        const msg: MessageRecord = {
            id,
            chatId,
            ordinal: list.length + 1,
            kind: 'regular',
            direction: 'outbound',
            sender: { type: 'self', identity: 'ALEX0001', name: 'Alex' },
            text: input.text,
            status: { createdAt: new Date().toISOString(), sentAt: new Date().toISOString() },
            ...(quoted
                ? {
                      quotedMessageId: quoted.id,
                      quote: {
                          id: quoted.id,
                          senderName: quoted.sender.name,
                          text: quoted.text,
                      },
                  }
                : {}),
        };
        list.push(msg);
        this.messagesByChat.set(chatId, list);
        return { threemaMsgId: id };
    }

    public async sendFileMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: String(++this._nextId) };
    }

    public async toggleReaction(
        chatId: string,
        messageId: string,
        emoji: string,
        action: 'toggle' | 'add' | 'remove' = 'toggle',
    ): Promise<ToggleReactionResult> {
        if (this.hangReaction) {
            await new Promise((r) => setTimeout(r, 500));
        }
        const list = this.messagesByChat.get(chatId) ?? [];
        const idx = list.findIndex((m) => m.id === messageId);
        if (idx < 0) return { ok: false, applied: false, emoji, reason: 'message_not_found' };
        const msg = list[idx]!;
        const current = [...(msg.reactions ?? [])];
        const rxIdx = current.findIndex((r) => r.emoji === emoji);
        const alreadyMine = rxIdx >= 0 && current[rxIdx]!.byMe;
        const apply = action === 'add' ? true : action === 'remove' ? false : !alreadyMine;

        if (apply) {
            if (rxIdx >= 0) {
                const prev = current[rxIdx]!;
                if (!prev.byMe) {
                    current[rxIdx] = {
                        emoji,
                        count: prev.count + 1,
                        byMe: true,
                        senders: [...(prev.senders ?? []), { identity: 'ALEX0001', name: 'Alex', isSelf: true, at: new Date().toISOString() }],
                    };
                }
            } else {
                current.push({
                    emoji,
                    count: 1,
                    byMe: true,
                    senders: [{ identity: 'ALEX0001', name: 'Alex', isSelf: true, at: new Date().toISOString() }],
                });
            }
        } else if (rxIdx >= 0) {
            const prev = current[rxIdx]!;
            if (prev.count <= 1) {
                current.splice(rxIdx, 1);
            } else {
                current[rxIdx] = {
                    emoji,
                    count: prev.count - 1,
                    byMe: false,
                    senders: (prev.senders ?? []).filter((s) => !s.isSelf),
                };
            }
        }
        list[idx] = { ...msg, reactions: current.length > 0 ? current : undefined };
        this.emit({
            type: 'message.updated',
            chatId,
            dedupeKey: `rx:${chatId}:${messageId}:${emoji}:${Date.now()}`,
            payload: { chatId, messageId, emoji, applied: apply },
        });
        return { ok: true, applied: apply, emoji };
    }

    public async editMessage(chatId: string, messageId: string, text: string): Promise<MessageMutationResult> {
        const list = this.messagesByChat.get(chatId) ?? [];
        const idx = list.findIndex((m) => m.id === messageId);
        if (idx < 0) return { ok: false, reason: 'message_not_found' };
        const msg = list[idx]!;
        if (msg.direction !== 'outbound') return { ok: false, reason: 'not_outbound' };
        const now = new Date().toISOString();
        const prevHistory = msg.history ?? [];
        list[idx] = {
            ...msg,
            text,
            status: { ...msg.status, editedAt: now },
            history: [...prevHistory, { text: msg.text ?? '', editedAt: now }],
        };
        this.emit({
            type: 'message.updated',
            chatId,
            dedupeKey: `edit:${chatId}:${messageId}:${Date.now()}`,
            payload: { chatId, messageId },
        });
        return { ok: true };
    }

    public async deleteMessage(
        chatId: string,
        messageId: string,
        scope: 'everyone' | 'local',
    ): Promise<MessageMutationResult & { readonly scope?: 'everyone' | 'local' }> {
        const list = this.messagesByChat.get(chatId) ?? [];
        const idx = list.findIndex((m) => m.id === messageId);
        if (idx < 0) return { ok: false, reason: 'message_not_found' };
        const msg = list[idx]!;
        if (scope === 'everyone') {
            if (msg.direction !== 'outbound') return { ok: false, reason: 'not_outbound' };
            list[idx] = {
                ...msg,
                kind: 'deleted',
                text: undefined,
                reactions: undefined,
                status: { ...msg.status, deletedAt: new Date().toISOString() },
            };
            this.emit({
                type: 'message.updated',
                chatId,
                dedupeKey: `del-all:${chatId}:${messageId}:${Date.now()}`,
                payload: { chatId, messageId },
            });
            return { ok: true, scope: 'everyone' };
        }
        list.splice(idx, 1);
        this.emit({
            type: 'message.deleted',
            chatId,
            dedupeKey: `del-local:${chatId}:${messageId}:${Date.now()}`,
            payload: { chatId, messageId, scope: 'local' },
        });
        return { ok: true, scope: 'local' };
    }

    public async forwardMessage(
        fromChatId: string,
        messageId: string,
        targetChatIds: readonly string[],
    ): Promise<ForwardMessageResult> {
        const src = (this.messagesByChat.get(fromChatId) ?? []).find((m) => m.id === messageId);
        if (!src) return { ok: false, forwardedTo: [], reason: 'message_not_found' };
        this.forwardedCalls.push({ fromChatId, messageId, targetChatIds });
        for (const tid of targetChatIds) {
            const list = this.messagesByChat.get(tid) ?? [];
            list.push({
                ...src,
                id: String(++this._nextId),
                chatId: tid,
                ordinal: list.length + 1,
                direction: 'outbound',
                sender: { type: 'self', identity: 'ALEX0001', name: 'Alex' },
                status: { createdAt: new Date().toISOString(), sentAt: new Date().toISOString() },
            });
            this.messagesByChat.set(tid, list);
        }
        return { ok: true, forwardedTo: targetChatIds };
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

function makeHarness(sendTimeoutMs = 2000) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-slice1-'));
    const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
    const webToken = 'webgui-token-slice1-secret';
    const assistToken = 'assist-token-slice1-secret';
    const auth = new AuthEngine({
        profile: 'alex',
        profileKind: 'personal',
        tokens: [
            { id: 'web', scope: 'webgui', tokenSha256Hex: sha256Hex(webToken) },
            {
                id: 'assist',
                scope: 'assist',
                tokenSha256Hex: sha256Hex(assistToken),
                readAllowlist: ['contact:DOM11111'],
                sendAllowlist: ['contact:DOM11111'],
            },
        ],
    });
    const runtime = new Slice1MockRuntime();
    const server = new ThreemaCoreServer({
        host: '127.0.0.1',
        port: 0,
        auth,
        meta,
        runtime,
        webDir: path.join(repoRoot, 'web'),
        sendTimeoutMs,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    return { tmpDir, meta, auth, runtime, server, webToken, assistToken };
}

describe('Slice 1: Message Actions HTTP API (security, validation, mutations, cache)', () => {
    it('enforces webgui-only scope and rejects hostile payloads on reactions, edit, delete, and forward', async () => {
        const h = makeHarness(150);
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const webHdr = { authorization: `Bearer ${h.webToken}`, 'content-type': 'application/json' };
        const assistHdr = { authorization: `Bearer ${h.assistToken}`, 'content-type': 'application/json' };

        try {
            // Assist token MUST be denied on all 5 mutation endpoints & starred listing
            const assistStarList = await fetch(`${base}/v1/starred-messages`, { headers: assistHdr });
            assert.equal(assistStarList.status, 403, 'Expected 403 for assist on GET /v1/starred-messages');
            for (const [method, url, body] of [
                ['POST', '/v1/conversations/contact:DOM11111/messages/1001/reactions', { emoji: '👍' }],
                ['PATCH', '/v1/conversations/contact:DOM11111/messages/1002', { text: 'edited' }],
                ['DELETE', '/v1/conversations/contact:DOM11111/messages/1002?scope=local', undefined],
                ['POST', '/v1/conversations/contact:DOM11111/messages/1001/forward', { targetChatIds: ['contact:BJO22222'] }],
                ['POST', '/v1/conversations/contact:DOM11111/messages/1001/star', { starred: true }],
            ] as const) {
                const res = await fetch(`${base}${url}`, {
                    method,
                    headers: assistHdr,
                    ...(body ? { body: JSON.stringify(body) } : {}),
                });
                assert.equal(res.status, 403, `Expected 403 for assist on ${method} ${url}`);
            }

            // Hostile validation checks
            const badEmoji = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1001/reactions`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({ emoji: 'a\nb' }),
            });
            assert.equal(badEmoji.status, 400);

            const badScope = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1002?scope=nuclear`, {
                method: 'DELETE',
                headers: webHdr,
            });
            assert.equal(badScope.status, 400);

            const emptyEdit = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1002`, {
                method: 'PATCH',
                headers: webHdr,
                body: JSON.stringify({ text: '   ' }),
            });
            assert.equal(emptyEdit.status, 400);

            // Editing or deleting-for-everyone an inbound message MUST fail closed with 403
            const editInbound = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1001`, {
                method: 'PATCH',
                headers: webHdr,
                body: JSON.stringify({ text: 'hijack' }),
            });
            assert.equal(editInbound.status, 403);

            const delEveryoneInbound = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1001?scope=everyone`, {
                method: 'DELETE',
                headers: webHdr,
            });
            assert.equal(delEveryoneInbound.status, 403);

            // Timeout containment
            h.runtime.hangReaction = true;
            const timedOut = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1001/reactions`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({ emoji: '👍' }),
            });
            assert.equal(timedOut.status, 502);
            h.runtime.hangReaction = false;

            // Happy-path toggle reaction (add then remove)
            const rxAdd = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1001/reactions`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({ emoji: '👍' }),
            });
            assert.equal(rxAdd.status, 200);
            assert.equal((await rxAdd.json()).applied, true);

            const rxRem = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1001/reactions`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({ emoji: '👍' }),
            });
            assert.equal(rxRem.status, 200);
            assert.equal((await rxRem.json()).applied, false);

            // Happy-path edit outbound message
            const edited = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1002`, {
                method: 'PATCH',
                headers: webHdr,
                body: JSON.stringify({ text: 'Alles super!' }),
            });
            assert.equal(edited.status, 200);

            // Happy-path forward
            const fwd = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1001/forward`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({ targetChatIds: ['contact:BJO22222'] }),
            });
            assert.equal(fwd.status, 200);
            assert.deepEqual((await fwd.json()).forwardedTo, ['contact:BJO22222']);

            // Starred messages: reject bad payload, star -> list -> delete local auto-cleans star
            const badStar = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1001/star`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({ starred: 'yes' }),
            });
            assert.equal(badStar.status, 400);

            const starOn = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1001/star`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({
                    starred: true,
                    senderName: 'Alice',
                    textPreview: 'Hallo Alex, wie geht es?',
                    messageCreatedAt: '2026-12-13T15:59:00.000Z',
                }),
            });
            assert.equal(starOn.status, 200);
            assert.equal((await starOn.json()).starred, true);

            const starredList1 = await (await fetch(`${base}/v1/starred-messages`, { headers: webHdr })).json();
            assert.equal(starredList1.starred.length, 1);
            assert.equal(starredList1.starred[0].messageId, '1001');

            // Prime message cache, then locally delete 1001 and confirm cache does NOT resurrect it
            // and the orphaned star is also cleaned up
            const beforeDel = await (await fetch(`${base}/v1/conversations/contact:DOM11111/messages?limit=50`, { headers: webHdr })).json();
            assert.equal(beforeDel.messages.length, 2);

            const delLocal = await fetch(`${base}/v1/conversations/contact:DOM11111/messages/1001?scope=local`, {
                method: 'DELETE',
                headers: webHdr,
            });
            assert.equal(delLocal.status, 200);

            const afterDel = await (await fetch(`${base}/v1/conversations/contact:DOM11111/messages?limit=50`, { headers: webHdr })).json();
            assert.deepEqual(
                afterDel.messages.map((m: MessageRecord) => m.id),
                ['1002'],
            );
            const starredListAfterDel = await (await fetch(`${base}/v1/starred-messages`, { headers: webHdr })).json();
            assert.equal(starredListAfterDel.starred.length, 0);
        } finally {
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Slice 1: Real Chromium WebGUI E2E (menu, reactions, reply, edit, delete, forward, info, chat isolation)', () => {
    it('drives hover menu, quick reactions, quote reply, edit, forward, info, and chat-switch cleanup with zero errors', async () => {
        const pwPath =
            process.env.PLAYWRIGHT_CORE ||
            path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
        if (!fs.existsSync(pwPath)) {
            return;
        }
        const { chromium } = require(pwPath);

        const h = makeHarness(3000);
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const browser = await chromium.launch({ headless: true });
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];

        try {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            const page = await context.newPage();
            page.on('pageerror', (err: Error) => pageErrors.push(err.message));
            page.on('console', (msg: { type: () => string; text: () => string }) => {
                if (msg.type() === 'error') consoleErrors.push(msg.text());
            });

            await page.goto(base, { waitUntil: 'networkidle' });
            await page.fill('#token-input', h.webToken);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row');
            consoleErrors.length = 0; // ignore expected pre-login 401 probe on /auth/session
            await page.click('.chat-row[data-chat-id="contact:DOM11111"]');
            await page.waitForSelector('.msg-row[data-message-id="1001"]');

            // 1. Hover inbound bubble 1001, open popover menu, react with 👍
            const row1001 = page.locator('.msg-row[data-message-id="1001"]');
            await row1001.hover();
            await row1001.locator('.msg-hover-btn[aria-label="Weitere Nachrichtenaktionen"]').click();
            await page.waitForSelector('#msg-context-popover:popover-open');
            // Inbound message must NOT show Edit
            assert.equal(await page.locator('#msg-context-items button[data-action="edit"]').count(), 0);
            // Click 👍 quick reaction
            await page.locator('#msg-context-reactions button[aria-label="Mit 👍 reagieren"]').click();
            await page.waitForSelector('.msg-row[data-message-id="1001"] .reaction-chip.is-mine');

            // 2. Reply to inbound message 1001
            await row1001.hover();
            await row1001.locator('.msg-hover-btn[aria-label="Antworten"]').click();
            await page.waitForSelector('#composer-action-bar[data-mode="replying"]:not([hidden])');
            await page.fill('#composer-input', 'Mir geht es super!');
            await page.click('#send-btn');
            await page.waitForSelector('.bubble-quote');
            assert.equal(h.runtime.sentTexts.at(-1)?.quoteMessageId, '1001');

            // 3. Edit outbound message 1002 & verify Bearbeitet badge + Info dialog
            const row1002 = page.locator('.msg-row[data-message-id="1002"]');
            await row1002.hover();
            await row1002.locator('.msg-hover-btn[aria-label="Weitere Nachrichtenaktionen"]').click();
            await page.waitForSelector('#msg-context-items button[data-action="edit"]');
            await page.click('#msg-context-items button[data-action="edit"]');
            await page.waitForSelector('#composer-action-bar[data-mode="editing"]:not([hidden])');
            assert.equal(await page.inputValue('#composer-input'), 'Alles bestens!');
            await page.fill('#composer-input', 'Alles allerbestens!');
            await page.click('#send-btn');
            await page.waitForSelector('.msg-row[data-message-id="1002"] .bubble-edited-badge');

            // Open Info dialog via Bearbeitet badge
            await page.click('.msg-row[data-message-id="1002"] .bubble-edited-badge');
            await page.waitForSelector('#msg-info-dialog[open]');
            const infoText = await page.locator('#msg-info-body').textContent();
            assert.ok(infoText?.includes('Bearbeitungshistorie'), 'Info dialog should show edit history');
            await page.click('#msg-info-close');

            // 4. Isolation invariant: switching chat while editing clears composer action bar!
            await row1002.hover();
            await row1002.locator('.msg-hover-btn[aria-label="Weitere Nachrichtenaktionen"]').click();
            await page.click('#msg-context-items button[data-action="edit"]');
            await page.waitForSelector('#composer-action-bar[data-mode="editing"]:not([hidden])');
            await page.click('.chat-row[data-chat-id="contact:BJO22222"]');
            await page.waitForSelector('.msg-row[data-message-id="2001"]');
            assert.equal(await page.locator('#composer-action-bar').getAttribute('hidden'), '');

            // 5. Switch back, open Forward dialog and forward 1001 to Bob
            await page.click('.chat-row[data-chat-id="contact:DOM11111"]');
            await page.waitForSelector('.msg-row[data-message-id="1001"]');
            await row1001.hover();
            await row1001.locator('.msg-hover-btn[aria-label="Weitere Nachrichtenaktionen"]').click();
            await page.click('#msg-context-items button[data-action="forward"]');
            await page.waitForSelector('#msg-forward-dialog[open]');
            await page.click('.forward-row[data-chat-id="contact:BJO22222"]');
            await page.click('#msg-forward-submit');
            await page.waitForFunction(() => !document.getElementById('msg-forward-dialog')?.hasAttribute('open'));
            assert.equal(h.runtime.forwardedCalls.length, 1);

            // 6. Delete dialog: inbound hides "Für alle löschen", outbound shows it
            await row1001.hover();
            await row1001.locator('.msg-hover-btn[aria-label="Weitere Nachrichtenaktionen"]').click();
            await page.click('#msg-context-items button[data-action="delete"]');
            await page.waitForSelector('#msg-delete-dialog[open]');
            assert.equal(await page.locator('#msg-delete-everyone-btn').isVisible(), false);
            await page.click('#msg-delete-cancel-btn');

            await row1002.hover();
            await row1002.locator('.msg-hover-btn[aria-label="Weitere Nachrichtenaktionen"]').click();
            await page.click('#msg-context-items button[data-action="delete"]');
            await page.waitForSelector('#msg-delete-dialog[open]');
            assert.equal(await page.locator('#msg-delete-everyone-btn').isVisible(), true);
            await page.click('#msg-delete-everyone-btn');
            await page.waitForSelector('.msg-row[data-message-id="1002"] .bubble-deleted');

            assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
            assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
        } finally {
            await browser.close();
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });

    it('preserves native context menu on links and text selections while keeping custom bubble menu elsewhere', async () => {
        const pwPath =
            process.env.PLAYWRIGHT_CORE ||
            path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
        if (!fs.existsSync(pwPath)) {
            return;
        }
        const { chromium } = require(pwPath);

        const h = makeHarness(3000);
        h.runtime.messagesByChat.get('contact:DOM11111')!.push({
            id: '1003',
            chatId: 'contact:DOM11111',
            ordinal: 3,
            kind: 'regular',
            direction: 'inbound',
            sender: { type: 'contact', identity: 'DOM11111', name: 'Alice' },
            text: 'Schau mal https://example.com/test hier rein',
            status: { createdAt: '2026-12-13T16:01:00.000Z', receivedAt: '2026-12-13T16:01:01.000Z' },
        });
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const browser = await chromium.launch({ headless: true });

        try {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            const page = await context.newPage();

            await page.goto(base, { waitUntil: 'networkidle' });
            await page.fill('#token-input', h.webToken);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row');
            await page.click('.chat-row[data-chat-id="contact:DOM11111"]');
            await page.waitForSelector('.msg-row[data-message-id="1003"] a');

            // 1. Right-click directly on a link without selecting text -> native menu allowed
            const linkResult = await page.evaluate(() => {
                window.getSelection()?.removeAllRanges();
                const link = document.querySelector('.msg-row[data-message-id="1003"] a');
                if (!link) throw new Error('link missing');
                const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 });
                link.dispatchEvent(ev);
                const popoverOpen = Boolean(document.querySelector('#msg-context-popover:popover-open'));
                return { defaultPrevented: ev.defaultPrevented, popoverOpen };
            });
            assert.equal(linkResult.defaultPrevented, false, 'right-click on link must not call preventDefault');
            assert.equal(linkResult.popoverOpen, false, 'right-click on link must not open custom message popover');

            // 2. Right-click on selected plain text -> native menu allowed
            const selectionResult = await page.evaluate(() => {
                const textEl = document.querySelector('.msg-row[data-message-id="1001"] .bubble-text');
                if (!textEl) throw new Error('bubble-text missing');
                const range = document.createRange();
                range.selectNodeContents(textEl);
                const sel = window.getSelection();
                sel?.removeAllRanges();
                sel?.addRange(range);
                const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 });
                textEl.dispatchEvent(ev);
                const popoverOpen = Boolean(document.querySelector('#msg-context-popover:popover-open'));
                sel?.removeAllRanges();
                return { defaultPrevented: ev.defaultPrevented, popoverOpen };
            });
            assert.equal(selectionResult.defaultPrevented, false, 'right-click on selected text must not call preventDefault');
            assert.equal(selectionResult.popoverOpen, false, 'right-click on selected text must not open custom message popover');

            // 3. Right-click on plain bubble without link or selection -> custom message menu opens
            const bubbleResult = await page.evaluate(() => {
                window.getSelection()?.removeAllRanges();
                const textEl = document.querySelector('.msg-row[data-message-id="1001"] .bubble-text');
                if (!textEl) throw new Error('bubble-text missing');
                const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 });
                textEl.dispatchEvent(ev);
                const popoverOpen = Boolean(document.querySelector('#msg-context-popover:popover-open'));
                return { defaultPrevented: ev.defaultPrevented, popoverOpen };
            });
            assert.equal(bubbleResult.defaultPrevented, true, 'right-click on plain bubble should call preventDefault');
            assert.equal(bubbleResult.popoverOpen, true, 'right-click on plain bubble should open custom message popover');

            // 4. Escape cascade: detail dialog -> composer reply -> active chat, plus Ctrl+K search
            await page.keyboard.press('Escape'); // closes open popover first
            await page.click('#chat-header-info-btn');
            await page.waitForSelector('#chat-info-dialog[open]');
            await page.keyboard.press('Escape');
            await page.waitForFunction(() => !document.getElementById('chat-info-dialog')?.hasAttribute('open'));
            assert.equal(await page.locator('#app-view').evaluate((el: Element) => el.classList.contains('has-open-chat')), true);

            // Start reply, blur composer, Esc cancels reply without closing chat
            const row1001 = page.locator('.msg-row[data-message-id="1001"]');
            await row1001.hover();
            await row1001.locator('.msg-hover-btn[aria-label="Antworten"]').click();
            await page.waitForSelector('#composer-action-bar[data-mode="replying"]:not([hidden])');
            await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
            await page.keyboard.press('Escape');
            assert.equal(await page.locator('#composer-action-bar').getAttribute('hidden'), '');
            assert.equal(await page.locator('#app-view').evaluate((el: Element) => el.classList.contains('has-open-chat')), true);

            // Next Esc closes the active conversation
            await page.keyboard.press('Escape');
            await page.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));

            // Ctrl+K opens & focuses search; Esc clears and hides it
            await page.keyboard.press('Control+k');
            await page.waitForSelector('#search-box:not([hidden])');
            assert.equal(await page.evaluate(() => document.activeElement?.id), 'search-input');
            await page.keyboard.type('Alice');
            await page.keyboard.press('Escape');
            assert.equal(await page.inputValue('#search-input'), '');
            assert.equal(await page.locator('#search-box').getAttribute('hidden'), '');
        } finally {
            await browser.close();
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });

    it('routes external link clicks through top-level navigation in Desktop App mode so Tauri on_navigation opens default browser', async () => {
        const pwPath =
            process.env.PLAYWRIGHT_CORE ||
            path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
        if (!fs.existsSync(pwPath)) {
            return;
        }
        const { chromium } = require(pwPath);

        const h = makeHarness(3000);
        h.runtime.messagesByChat.get('contact:DOM11111')!.push({
            id: '1003',
            chatId: 'contact:DOM11111',
            ordinal: 3,
            kind: 'regular',
            direction: 'inbound',
            sender: { type: 'contact', identity: 'DOM11111', name: 'Alice' },
            text: 'Link: https://example.com/desktop-test',
            status: { createdAt: '2026-12-13T16:01:00.000Z', receivedAt: '2026-12-13T16:01:01.000Z' },
        });
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const browser = await chromium.launch({ headless: true });

        try {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            await context.addInitScript(() => {
                (window as unknown as { __THREEMA_DESKTOP__: unknown }).__THREEMA_DESKTOP__ = Object.freeze({
                    platform: 'windows',
                    nativeNotifications: true,
                });
            });
            const page = await context.newPage();
            const navigatedExternal: string[] = [];
            await page.route('https://example.com/**', async (route: { request: () => { url: () => string }; abort: () => Promise<void> }) => {
                navigatedExternal.push(route.request().url());
                await route.abort();
            });

            await page.goto(base, { waitUntil: 'networkidle' });
            await page.fill('#token-input', h.webToken);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row');
            await page.click('.chat-row[data-chat-id="contact:DOM11111"]');
            await page.waitForSelector('.msg-row[data-message-id="1003"] a');

            await page.click('.msg-row[data-message-id="1003"] a');
            await page.waitForTimeout(150);
            assert.deepEqual(navigatedExternal, ['https://example.com/desktop-test']);
        } finally {
            await browser.close();
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });

    it('supports mobile touch long-press, subtle ⋮ button, bottom-sheet menu, Share Via, Star Message, and Forward without text-selection hijack', async () => {
        const pwPath =
            process.env.PLAYWRIGHT_CORE ||
            path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
        if (!fs.existsSync(pwPath)) {
            return;
        }
        const { chromium } = require(pwPath);

        const h = makeHarness(3000);
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const browser = await chromium.launch({ headless: true });
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];

        try {
            const context = await browser.newContext({
                viewport: { width: 390, height: 844 },
                hasTouch: true,
                isMobile: true,
                deviceScaleFactor: 2,
            });
            await context.addInitScript(() => {
                const calls: unknown[] = [];
                (window as unknown as { __sharedPayloads__: unknown[] }).__sharedPayloads__ = calls;
                Object.defineProperty(navigator, 'share', {
                    configurable: true,
                    value: async (data: unknown) => {
                        calls.push(data);
                    },
                });
            });

            const page = await context.newPage();
            page.on('pageerror', (err: Error) => pageErrors.push(err.message));
            page.on('console', (msg: { type: () => string; text: () => string }) => {
                if (msg.type() === 'error') consoleErrors.push(msg.text());
            });

            await page.goto(base, { waitUntil: 'networkidle' });
            await page.fill('#token-input', h.webToken);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row');
            consoleErrors.length = 0;
            await page.click('.chat-row[data-chat-id="contact:DOM11111"]');
            await page.waitForSelector('.msg-row[data-message-id="1001"]');

            // 1. Mobile layout invariants: zero horizontal overflow, user-select: none on touch bubble,
            //    compact ⋮ button visible while react/reply quick buttons stay hidden on hover:none.
            const layout = await page.evaluate(() => {
                const row = document.querySelector('.msg-row[data-message-id="1001"]');
                const bubbleText = row?.querySelector('.bubble-text');
                const moreBtn = row?.querySelector('.msg-hover-btn-more');
                const reactBtn = row?.querySelector('.msg-hover-btn-react');
                const replyBtn = row?.querySelector('.msg-hover-btn-reply');
                return {
                    scrollWidth: document.documentElement.scrollWidth,
                    innerWidth: window.innerWidth,
                    userSelect: bubbleText ? getComputedStyle(bubbleText).userSelect : '',
                    moreVisible: Boolean(moreBtn && getComputedStyle(moreBtn).display !== 'none' && moreBtn.getBoundingClientRect().width >= 24),
                    reactHidden: Boolean(!reactBtn || getComputedStyle(reactBtn).display === 'none'),
                    replyHidden: Boolean(!replyBtn || getComputedStyle(replyBtn).display === 'none'),
                };
            });
            assert.ok(layout.scrollWidth <= layout.innerWidth, `Mobile horizontal overflow: ${layout.scrollWidth} > ${layout.innerWidth}`);
            assert.equal(layout.userSelect, 'none', 'Touch bubble text must suppress accidental text-selection hijack');
            assert.equal(layout.moreVisible, true, 'Subtle ⋮ action trigger must be reachable on touch screens');
            assert.equal(layout.reactHidden, true, 'React icon should be collapsed into ⋮ sheet on hover:none');
            assert.equal(layout.replyHidden, true, 'Reply icon should be collapsed into ⋮ sheet on hover:none');

            // 2. Real touch long-press via CDP (touchStart -> hold 460ms -> touchEnd) MUST open bottom sheet
            //    and STAY open after finger lifts, with zero text selected!
            const cdp = await context.newCDPSession(page);
            const bubbleBox = await page.locator('.msg-row[data-message-id="1001"] .bubble').boundingBox();
            assert.ok(bubbleBox, 'Bubble 1001 boundingBox missing');
            const tx = Math.round(bubbleBox.x + bubbleBox.width / 2);
            const ty = Math.round(bubbleBox.y + bubbleBox.height / 2);
            await cdp.send('Input.dispatchTouchEvent', {
                type: 'touchStart',
                touchPoints: [{ x: tx, y: ty, id: 1 }],
            });
            await page.waitForTimeout(460);
            await cdp.send('Input.dispatchTouchEvent', {
                type: 'touchEnd',
                touchPoints: [],
            });
            await page.waitForTimeout(160);

            const sheetState = await page.evaluate(() => {
                const pop = document.getElementById('msg-context-popover');
                const open = Boolean(pop?.matches(':popover-open'));
                const rect = pop?.getBoundingClientRect();
                const actions = [...document.querySelectorAll('#msg-context-items button[data-action]')].map((b) =>
                    b.getAttribute('data-action'),
                );
                return {
                    open,
                    selection: window.getSelection()?.toString() || '',
                    bottom: rect ? Math.round(rect.bottom) : 0,
                    width: rect ? Math.round(rect.width) : 0,
                    innerHeight: window.innerHeight,
                    innerWidth: window.innerWidth,
                    actions,
                    quickRxCount: document.querySelectorAll('#msg-context-reactions .msg-quick-rx-btn').length,
                };
            });
            assert.equal(sheetState.open, true, 'Long-press bottom sheet must remain open after finger lifts');
            assert.equal(sheetState.selection, '', 'Long-press must not leave browser text selection');
            assert.ok(Math.abs(sheetState.bottom - sheetState.innerHeight) <= 2, `Bottom sheet should sit flush at bottom (${sheetState.bottom} vs ${sheetState.innerHeight})`);
            assert.ok(sheetState.width >= sheetState.innerWidth - 2, `Bottom sheet should span mobile width (${sheetState.width} vs ${sheetState.innerWidth})`);
            assert.ok(sheetState.quickRxCount >= 6, 'Quick reaction smileys must appear at top of mobile sheet');
            for (const act of ['reply', 'forward', 'copy', 'share', 'star', 'info', 'delete']) {
                assert.ok(sheetState.actions.includes(act), `Expected action "${act}" in mobile sheet, got: ${sheetState.actions.join(', ')}`);
            }

            // 3. Share Via invokes navigator.share with message text
            await page.click('#msg-context-items button[data-action="share"]');
            const shared = await page.evaluate(() => (window as unknown as { __sharedPayloads__: unknown[] }).__sharedPayloads__);
            assert.deepEqual(shared, [{ text: 'Hallo Alex, wie geht es?' }]);

            // 4. Tap ⋮ button -> Star Message -> verify ★ badge on bubble & Starred Messages dialog jump
            await page.locator('.msg-row[data-message-id="1001"] .msg-hover-btn-more').click();
            await page.waitForSelector('#msg-context-popover:popover-open');
            await page.click('#msg-context-items button[data-action="star"]');
            await page.waitForSelector('.msg-row[data-message-id="1001"] .bubble-star-badge');

            // Back to chat list on mobile -> open Starred Messages dialog -> jump back to message 1001
            await page.click('#back-btn');
            await page.waitForSelector('#starred-btn.has-starred');
            await page.click('#starred-btn');
            await page.waitForSelector('#starred-dialog[open]');
            await page.click('#starred-list .starred-row[data-message-id="1001"] .starred-row-main');
            await page.waitForSelector('.msg-row[data-message-id="1001"]');
            assert.equal(await page.locator('#starred-dialog').getAttribute('open'), null);

            // 5. Forward from mobile ⋮ button to Bob
            await page.locator('.msg-row[data-message-id="1001"] .msg-hover-btn-more').click();
            await page.waitForSelector('#msg-context-popover:popover-open');
            await page.click('#msg-context-items button[data-action="forward"]');
            await page.waitForSelector('#msg-forward-dialog[open]');
            await page.click('.forward-row[data-chat-id="contact:BJO22222"]');
            await page.click('#msg-forward-submit');
            await page.waitForFunction(() => !document.getElementById('msg-forward-dialog')?.hasAttribute('open'));
            assert.equal(h.runtime.forwardedCalls.length, 1);

            assert.deepEqual(pageErrors, [], `Unexpected mobile page errors: ${pageErrors.join('; ')}`);
            assert.deepEqual(consoleErrors, [], `Unexpected mobile console errors: ${consoleErrors.join('; ')}`);
        } finally {
            await browser.close();
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });
});
