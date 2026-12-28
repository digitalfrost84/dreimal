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
    MessageRecord,
    RuntimeEvent,
    RuntimeStatus,
    ThreemaRuntime,
} from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const ts = require(path.join(repoRoot, 'node_modules', 'typescript'));

function loadAdapterMutationHelpers(): {
    normalizeReactions: (rawList: unknown) => Record<string, unknown>[] | undefined;
    computeMessageMutationSnapshot: (mvm: any) => any;
    classifyMessageMutation: (prev: any, next: any) => string | null;
    createMessageMutationTracker: (
        emitEvent: (ev: Record<string, unknown>) => void,
        isHydrated: () => boolean,
        maxSnapshots?: number,
    ) => {
        observe: (chatId: string, mvm: any, allowEmit?: boolean) => { emittedStatus: boolean; emittedUpdate: boolean };
        clearChat: (chatId: string) => void;
        clearAll: () => void;
    };
    createConversationMessageWatcher: (
        entry: {
            chatId: string;
            bundle: any;
            unsubVm?: () => void;
            unsubMsgs?: () => void;
            unsubMsgDelta?: () => void;
            msgUnsubs: Map<any, () => void>;
            initialHydrationDone: boolean;
            closed: boolean;
            lastUsedAt: number;
        },
        observe: (chatId: string, mvm: any, allowEmit?: boolean) => void,
        isHydrated: () => boolean,
    ) => {
        attach: (msgSetStore: any) => Promise<void>;
        watchBundle: (mb: any, allowInitialEmit: boolean) => Promise<void>;
        unwatchBundle: (mb: any) => void;
        cleanup: () => void;
    };
} {
    const src = fs.readFileSync(path.join(repoRoot, 'adapter', 'threema-backend-adapter.ts'), 'utf8');
    const startIdx = src.indexOf('let wasmInitialized = false;');
    const endIdx = src.indexOf('export interface PairProfileOptions');
    assert.ok(startIdx >= 0 && endIdx > startIdx, 'Could not locate pure helper section in adapter');
    const section = src.slice(startIdx, endIdx);
    const transpiled = ts.transpileModule(section, {
        compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            strict: false,
        },
        reportDiagnostics: true,
    });
    const errors = (transpiled.diagnostics || []).filter((d: any) => d.category === ts.DiagnosticCategory.Error);
    assert.equal(errors.length, 0, `Transpile errors: ${errors.map((e: any) => e.messageText).join('; ')}`);

    const fn = new Function(
        'EMOJI_LIST',
        'fs',
        'path',
        `${transpiled.outputText}
return {
    normalizeReactions,
    computeMessageMutationSnapshot,
    classifyMessageMutation,
    createMessageMutationTracker,
    createConversationMessageWatcher,
};`,
    );
    return fn([], fs, path);
}

class FakeReadableStore<T> {
    private _value: T;
    private readonly _subs = new Set<(val: T) => void>();

    public constructor(initial: T) {
        this._value = initial;
    }

    public get subscriberCount(): number {
        return this._subs.size;
    }

    public get(): T {
        return this._value;
    }

    public set(next: T): void {
        this._value = next;
        for (const fn of this._subs) {
            fn(next);
        }
    }

    public subscribe(fn: (val: T) => void): () => void {
        this._subs.add(fn);
        fn(this._value);
        return () => {
            this._subs.delete(fn);
        };
    }
}

class FakeMessageSetStore {
    private readonly _items = new Set<any>();
    private readonly _deltaSubs = new Set<(ev: [number, any[]]) => void>();

    public constructor(initial: any[] = []) {
        for (const item of initial) this._items.add(item);
    }

    public readonly delta = {
        subscribe: (fn: (ev: [number, any[]]) => void) => {
            this._deltaSubs.add(fn);
            return () => {
                this._deltaSubs.delete(fn);
            };
        },
    };

    public get deltaSubscriberCount(): number {
        return this._deltaSubs.size;
    }

    public async get(): Promise<Set<any>> {
        return new Set(this._items);
    }

    public add(items: any[]): void {
        for (const item of items) this._items.add(item);
        for (const fn of this._deltaSubs) fn([0, items]);
    }

    public remove(items: any[]): void {
        for (const item of items) this._items.delete(item);
        for (const fn of this._deltaSubs) fn([1, items]);
    }

    public clear(): void {
        const prev = Array.from(this._items);
        this._items.clear();
        for (const fn of this._deltaSubs) fn([2, prev]);
    }
}

function makeRegularVm(overrides: Record<string, unknown> = {}) {
    return {
        type: 'regular-message',
        id: 8910488585925069313n,
        ordinal: 10,
        direction: 'outbound',
        sender: { type: 'self', identity: 'ALEX0001', name: 'Alex' },
        text: { raw: 'Das sieht richtig gut aus' },
        status: {
            created: { at: new Date('2026-12-28T15:39:22.000Z') },
            sent: { at: new Date('2026-12-28T15:39:22.500Z') },
            delivered: { at: new Date('2026-12-28T15:39:23.000Z') },
            read: { at: new Date('2026-12-28T15:39:39.000Z') },
        },
        emojiReactions: [],
        history: [],
        ...overrides,
    };
}

describe('Adapter remote message mutation tracking', () => {
    it('emits message.updated for remote reaction add/remove/re-add with unique dedupeKeys and deduplicates double observations', () => {
        const helpers = loadAdapterMutationHelpers();
        const emitted: Record<string, unknown>[] = [];
        let hydrated = false;
        const tracker = helpers.createMessageMutationTracker((ev) => emitted.push(ev), () => hydrated);

        const chatId = 'contact:ALICE001';
        const baseVm = makeRegularVm();

        // Startup seed before hydrated=true emits nothing
        tracker.observe(chatId, baseVm, hydrated);
        assert.equal(emitted.length, 0);

        hydrated = true;

        // Remote contact adds 👍 on outbound message
        const withThumb = makeRegularVm({
            emojiReactions: [
                {
                    emoji: '👍',
                    direction: 'inbound',
                    at: new Date('2026-12-28T15:39:56.000Z'),
                    sender: { type: 'contact', identity: 'ALICE001', name: 'Alice' },
                },
            ],
        });
        tracker.observe(chatId, withThumb, hydrated);
        // Second observer (e.g. msgSetStore + lastMessageSub) reporting the same VM must NOT emit a duplicate
        tracker.observe(chatId, withThumb, hydrated);
        assert.equal(emitted.length, 1);
        assert.equal(emitted[0]?.type, 'message.updated');
        assert.deepEqual(emitted[0]?.payload, {
            chatId,
            messageId: '8910488585925069313',
            kind: 'reaction',
        });

        // Remote withdraws 👍
        tracker.observe(chatId, baseVm, hydrated);
        assert.equal(emitted.length, 2);

        // Remote adds 👍 again (non-monotonic toggle): MUST NOT collide on dedupeKey
        tracker.observe(chatId, withThumb, hydrated);
        assert.equal(emitted.length, 3);
        const dedupeKeys = new Set(emitted.map((e) => String(e.dedupeKey)));
        assert.equal(dedupeKeys.size, 3, 'Each reaction transition must carry a unique dedupeKey');

        // Sender swap with identical reaction count (Alice -> Bob) still emits update
        const swappedSender = makeRegularVm({
            emojiReactions: [
                {
                    emoji: '👍',
                    direction: 'inbound',
                    at: new Date('2026-12-28T15:40:10.000Z'),
                    sender: { type: 'contact', identity: 'BOB00002', name: 'Bob' },
                },
            ],
        });
        tracker.observe(chatId, swappedSender, hydrated);
        assert.equal(emitted.length, 4);
    });

    it('watches open-conversation messageSetStore for non-last reactions, edits, polls, deletes-for-everyone, statuses, and cleans up on removal', async () => {
        const helpers = loadAdapterMutationHelpers();
        const emitted: Record<string, unknown>[] = [];
        const hydrated = true;
        const tracker = helpers.createMessageMutationTracker((ev) => emitted.push(ev), () => hydrated);

        const chatId = 'contact:ALICE001';
        const olderStore = new FakeReadableStore(
            makeRegularVm({
                id: 1001n,
                ordinal: 1,
                text: { raw: 'Older message' },
                status: {
                    created: { at: new Date('2026-12-28T10:00:00.000Z') },
                    sent: { at: new Date('2026-12-28T10:00:01.000Z') },
                },
            }),
        );
        const pollStore = new FakeReadableStore(
            makeRegularVm({
                id: 1002n,
                ordinal: 2,
                text: undefined,
                pollData: {
                    pollId: 'poll-1',
                    pollCreatorIdentity: 'ALEX0001',
                    selfReceiverData: { identity: 'ALEX0001' },
                    description: 'Mittagessen?',
                    pollState: 0,
                    answerType: 0,
                    announceType: 1,
                    numberOfParticipants: 2,
                    choices: [{ choiceId: 0, description: 'Pizza', votes: [] }],
                },
            }),
        );
        const olderBundle = { viewModelStore: olderStore };
        const pollBundle = { viewModelStore: pollStore };
        const msgSetStore = new FakeMessageSetStore([olderBundle, pollBundle]);

        const entry = {
            chatId,
            bundle: {},
            msgUnsubs: new Map<any, () => void>(),
            initialHydrationDone: false,
            closed: false,
            lastUsedAt: Date.now(),
        };
        const watcher = helpers.createConversationMessageWatcher(entry, tracker.observe, () => hydrated);
        await watcher.attach(msgSetStore);
        entry.initialHydrationDone = true;

        // Initial seed must not emit spurious events
        assert.equal(emitted.length, 0);
        assert.equal(olderStore.subscriberCount, 1);
        assert.equal(pollStore.subscriberCount, 1);

        // 1. Remote 👍 reaction on non-last older message
        olderStore.set(
            makeRegularVm({
                id: 1001n,
                ordinal: 1,
                text: { raw: 'Older message' },
                status: {
                    created: { at: new Date('2026-12-28T10:00:00.000Z') },
                    sent: { at: new Date('2026-12-28T10:00:01.000Z') },
                },
                emojiReactions: [
                    {
                        emoji: '👍',
                        direction: 'inbound',
                        at: new Date('2026-12-28T15:39:56.000Z'),
                        sender: { type: 'contact', identity: 'ALICE001', name: 'Alice' },
                    },
                ],
            }),
        );
        assert.equal(emitted.length, 1);
        assert.deepEqual(emitted[0]?.payload, { chatId, messageId: '1001', kind: 'reaction' });

        // 2. Remote read status on non-last older message
        olderStore.set(
            makeRegularVm({
                id: 1001n,
                ordinal: 1,
                text: { raw: 'Older message' },
                status: {
                    created: { at: new Date('2026-12-28T10:00:00.000Z') },
                    sent: { at: new Date('2026-12-28T10:00:01.000Z') },
                    read: { at: new Date('2026-12-28T15:40:00.000Z') },
                },
                emojiReactions: [
                    {
                        emoji: '👍',
                        direction: 'inbound',
                        at: new Date('2026-12-28T15:39:56.000Z'),
                        sender: { type: 'contact', identity: 'ALICE001', name: 'Alice' },
                    },
                ],
            }),
        );
        assert.equal(emitted.length, 2);
        assert.equal(emitted[1]?.type, 'message.status');
        assert.deepEqual(emitted[1]?.payload, { chatId, messageId: '1001', status: 'read' });

        // 3. Remote edit on non-last message
        olderStore.set(
            makeRegularVm({
                id: 1001n,
                ordinal: 1,
                text: { raw: 'Older message (edited)' },
                status: {
                    created: { at: new Date('2026-12-28T10:00:00.000Z') },
                    sent: { at: new Date('2026-12-28T10:00:01.000Z') },
                    read: { at: new Date('2026-12-28T15:40:00.000Z') },
                    edited: { at: new Date('2026-12-28T15:41:00.000Z') },
                },
                history: [{ text: 'Older message', editedAt: new Date('2026-12-28T10:00:00.000Z') }],
                emojiReactions: [
                    {
                        emoji: '👍',
                        direction: 'inbound',
                        at: new Date('2026-12-28T15:39:56.000Z'),
                        sender: { type: 'contact', identity: 'ALICE001', name: 'Alice' },
                    },
                ],
            }),
        );
        assert.equal(emitted.length, 3);
        assert.deepEqual(emitted[2]?.payload, { chatId, messageId: '1001', kind: 'edit' });

        // 4. Remote poll vote
        pollStore.set(
            makeRegularVm({
                id: 1002n,
                ordinal: 2,
                text: undefined,
                pollData: {
                    pollId: 'poll-1',
                    pollCreatorIdentity: 'ALEX0001',
                    selfReceiverData: { identity: 'ALEX0001' },
                    description: 'Mittagessen?',
                    pollState: 0,
                    answerType: 0,
                    announceType: 1,
                    numberOfParticipants: 2,
                    choices: [
                        {
                            choiceId: 0,
                            description: 'Pizza',
                            votes: [{ senderIdentity: 'ALICE001', name: 'Alice' }],
                        },
                    ],
                },
            }),
        );
        assert.equal(emitted.length, 4);
        assert.deepEqual(emitted[3]?.payload, { chatId, messageId: '1002', kind: 'poll' });

        // 5. Remote delete-for-everyone (same message ID replaced with a deleted-message bundle via delta)
        const deletedStore = new FakeReadableStore({
            type: 'deleted-message',
            id: 1001n,
            ordinal: 1,
            direction: 'outbound',
            status: {
                created: { at: new Date('2026-12-28T10:00:00.000Z') },
                deleted: { at: new Date('2026-12-28T15:42:00.000Z') },
            },
        });
        const deletedBundle = { viewModelStore: deletedStore };
        msgSetStore.remove([olderBundle]);
        assert.equal(olderStore.subscriberCount, 0, 'Removed bundle must be unsubscribed immediately');
        msgSetStore.add([deletedBundle]);
        await new Promise((r) => setImmediate(r));
        assert.equal(emitted.length, 5);
        assert.deepEqual(emitted[4]?.payload, { chatId, messageId: '1001', kind: 'deleted-everyone' });

        // 6. Cleanup unsubscribes all remaining message & delta subscriptions
        watcher.cleanup();
        assert.equal(pollStore.subscriberCount, 0);
        assert.equal(deletedStore.subscriberCount, 0);
        assert.equal(msgSetStore.deltaSubscriberCount, 0);
    });
});

class RemoteMutationMockRuntime implements ThreemaRuntime {
    public conversations: ConversationSummary[] = [
        {
            chatId: 'contact:ALICE001',
            type: 'contact',
            identity: 'ALICE001',
            displayName: 'Alice',
            unreadCount: 0,
            totalMessageCount: 75,
            pinned: false,
            archived: false,
            isTyping: false,
            lastMessagePreview: 'Super Sache!',
            lastMessageDirection: 'outbound',
            lastMessageStatus: 'read',
            lastActivityAt: '2026-12-28T15:39:22.000Z',
        },
    ];

    public messages: MessageRecord[] = [];
    private readonly _listeners = new Set<(ev: RuntimeEvent) => void>();

    public constructor() {
        const baseMs = Date.parse('2026-12-28T14:00:00.000Z');
        for (let i = 1; i <= 75; i++) {
            const created = new Date(baseMs + i * 1000).toISOString();
            const isLast = i === 75;
            this.messages.push({
                id: String(1000 + i),
                chatId: 'contact:ALICE001',
                ordinal: i,
                kind: 'regular',
                direction: isLast ? 'outbound' : 'inbound',
                sender: isLast
                    ? { type: 'self', identity: 'ALEX0001', name: 'Alex' }
                    : { type: 'contact', identity: 'ALICE001', name: 'Alice' },
                text: isLast ? 'Super Sache!' : `Nachricht #${i}`,
                status: isLast
                    ? {
                          createdAt: created,
                          sentAt: created,
                          deliveredAt: created,
                          readAt: created,
                      }
                    : { createdAt: created, receivedAt: created },
            });
        }
    }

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

    public async getMessages(chatId: string, options: { readonly before?: string; readonly limit: number }): Promise<MessageRecord[]> {
        if (chatId !== 'contact:ALICE001') return [];
        let list = [...this.messages];
        if (options.before) {
            const idx = list.findIndex((m) => m.id === options.before);
            list = idx >= 0 ? list.slice(0, idx) : [];
        }
        return list.slice(-options.limit);
    }

    public async getMessagesAround(chatId: string, messageId: string, limit = 40): Promise<MessageRecord[]> {
        if (chatId !== 'contact:ALICE001') return [];
        const idx = this.messages.findIndex((m) => m.id === messageId);
        if (idx < 0) return [];
        const half = Math.max(1, Math.floor(limit / 2));
        const start = Math.max(0, idx - half);
        return this.messages.slice(start, start + limit);
    }

    public async sendTextMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: '9999' };
    }

    public async sendFileMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: '9998' };
    }

    public async markRead(): Promise<void> {}

    public async getMedia(): Promise<null> {
        return null;
    }

    public async getAvatar(): Promise<null> {
        return null;
    }

    public onEvent(listener: (ev: RuntimeEvent) => void): () => void {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }

    public async close(): Promise<void> {}
}

describe('End-to-end live remote reactions in WebGUI (outbound tail, non-monotonic toggle, scrolled-up older message)', () => {
    it('renders remote 👍 reactions live on outbound lastMessage, survives add->remove->add dedupe, and patches scrolled-up older messages', async () => {
        const pwPath =
            process.env.PLAYWRIGHT_CORE ||
            path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
        if (!fs.existsSync(pwPath)) {
            return; // skip browser assertion if playwright is absent in minimal CI
        }
        const { chromium } = require(pwPath);

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-remote-rx-'));
        const webguiToken = 'remote-rx-webgui-token-0123456789';
        const runtime = new RemoteMutationMockRuntime();
        const meta = new CoreMetaStore(path.join(tmpDir, 'core-meta.sqlite'));
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [{ id: 'test-webgui', tokenSha256Hex: sha256Hex(webguiToken), scope: 'webgui' }],
        });
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime,
            webDir: path.join(repoRoot, 'web'),
            sendTimeoutMs: 4000,
            logger: { info: () => {}, warn: () => {}, error: () => {} },
        });

        const { port } = await server.start();
        const base = `http://127.0.0.1:${port}`;
        const browser = await chromium.launch({ headless: true });

        try {
            const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
            const pageErrors: string[] = [];
            page.on('pageerror', (err: Error) => pageErrors.push(err.message));

            await page.goto(`${base}/`, { waitUntil: 'networkidle' });
            await page.fill('#token-input', webguiToken);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('.msg-row[data-message-id="1075"]');

            // Initially no reactions on outbound last message 1075
            assert.equal(await page.locator('.msg-row[data-message-id="1075"] .reaction-chip').count(), 0);

            // 1. Remote 👍 arrives on outbound last message (exact bug scenario)
            const lastIdx = runtime.messages.findIndex((m) => m.id === '1075');
            const thumbReaction = [
                {
                    emoji: '👍',
                    count: 1,
                    byMe: false,
                    senders: [{ identity: 'ALICE001', name: 'Alice', at: '2026-12-28T15:39:56.000Z' }],
                },
            ];
            runtime.messages[lastIdx] = { ...runtime.messages[lastIdx]!, reactions: thumbReaction };
            runtime.emit({
                type: 'message.updated',
                chatId: 'contact:ALICE001',
                dedupeKey: `mupd:contact:ALICE001:1075:reaction:1:${Date.now()}`,
                payload: { chatId: 'contact:ALICE001', messageId: '1075', kind: 'reaction' },
            });

            await page.waitForSelector('.msg-row[data-message-id="1075"] .reaction-chip:not(.reaction-chip-add)');
            const chipTitle = await page
                .locator('.msg-row[data-message-id="1075"] .reaction-chip:not(.reaction-chip-add)')
                .first()
                .getAttribute('title');
            assert.ok(chipTitle?.includes('👍') && chipTitle.includes('Alice'), `Unexpected chip title: ${chipTitle}`);

            // 2. Remote withdraws 👍, then adds 👍 again -> must pass CoreMetaStore UNIQUE(dedupe_key) and update DOM both times
            runtime.messages[lastIdx] = { ...runtime.messages[lastIdx]!, reactions: undefined };
            runtime.emit({
                type: 'message.updated',
                chatId: 'contact:ALICE001',
                dedupeKey: `mupd:contact:ALICE001:1075:reaction:2:${Date.now()}`,
                payload: { chatId: 'contact:ALICE001', messageId: '1075', kind: 'reaction' },
            });
            await page.waitForFunction(
                () => document.querySelectorAll('.msg-row[data-message-id="1075"] .reaction-chip').length === 0,
            );

            runtime.messages[lastIdx] = { ...runtime.messages[lastIdx]!, reactions: thumbReaction };
            runtime.emit({
                type: 'message.updated',
                chatId: 'contact:ALICE001',
                dedupeKey: `mupd:contact:ALICE001:1075:reaction:3:${Date.now()}`,
                payload: { chatId: 'contact:ALICE001', messageId: '1075', kind: 'reaction' },
            });
            await page.waitForSelector('.msg-row[data-message-id="1075"] .reaction-chip:not(.reaction-chip-add)');

            // 3. Scroll up to reveal message 1005 (outside the latest 60-message tail), then react remotely to 1005
            await page.evaluate(() => {
                const el = document.getElementById('messages-scroll');
                if (el) el.scrollTop = 0;
            });
            await page.waitForSelector('.msg-row[data-message-id="1005"]', { timeout: 5000 });

            const oldIdx = runtime.messages.findIndex((m) => m.id === '1005');
            runtime.messages[oldIdx] = {
                ...runtime.messages[oldIdx]!,
                reactions: [
                    {
                        emoji: '❤️',
                        count: 1,
                        byMe: false,
                        senders: [{ identity: 'ALICE001', name: 'Alice', at: '2026-12-28T15:42:00.000Z' }],
                    },
                ],
            };
            runtime.emit({
                type: 'message.updated',
                chatId: 'contact:ALICE001',
                dedupeKey: `mupd:contact:ALICE001:1005:reaction:4:${Date.now()}`,
                payload: { chatId: 'contact:ALICE001', messageId: '1005', kind: 'reaction' },
            });
            await page.waitForSelector('.msg-row[data-message-id="1005"] .reaction-chip:not(.reaction-chip-add)', {
                timeout: 5000,
            });

            assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
        } finally {
            await browser.close();
            await server.close();
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
