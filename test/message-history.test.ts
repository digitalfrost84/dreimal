import * as os from 'node:os';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AuthEngine } from '../src/auth.ts';
import { MessageHistoryCache } from '../src/message-cache.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import type { ConversationSummary, MessageRecord, RuntimeEvent, ThreemaRuntime } from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';
// @ts-expect-error plain ESM browser module verified at runtime by Node 24
import { MessageHistoryStore } from '../web/message-history.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

function makeMessages(chatId: string, count: number, startOrdinal = 1): MessageRecord[] {
    const baseMs = Date.parse('2026-12-01T08:00:00.000Z');
    const out: MessageRecord[] = [];
    for (let i = 0; i < count; i++) {
        const ord = startOrdinal + i;
        // Spread across multiple days (~25 messages per day) so date-pill boundary seams are exercised
        const createdIso = new Date(baseMs + i * 55 * 60 * 1000).toISOString();
        const isOut = i % 3 === 0;
        out.push({
            id: String(1_000_000 + ord),
            chatId,
            ordinal: ord,
            kind: 'regular',
            direction: isOut ? 'outbound' : 'inbound',
            sender: isOut
                ? { type: 'self', identity: 'ALEX0001', name: 'Alex' }
                : { type: 'contact', identity: 'ALICE001', name: 'Alice' },
            text: `Nachricht #${ord} — Testinhalt für flüssiges Hochscrollen ohne Ruckeln.`,
            status: {
                createdAt: createdIso,
                ...(isOut ? { sentAt: createdIso, deliveredAt: createdIso, readAt: createdIso } : { receivedAt: createdIso }),
            },
        });
    }
    return out;
}

class PaginatedMockRuntime implements ThreemaRuntime {
    private readonly _listeners = new Set<(ev: RuntimeEvent) => void>();
    public readonly conversations: ConversationSummary[];
    public readonly allMessages: Map<string, MessageRecord[]>;
    public getMessagesCalls: Array<{ chatId: string; before?: string; limit: number }> = [];
    public initialWindowCap: number;
    public olderWindowCap: number;
    public olderDelayMs: number;

    public constructor(opts: {
        chatId: string;
        count: number;
        initialWindowCap?: number;
        olderWindowCap?: number;
        olderDelayMs?: number;
    }) {
        const msgs = makeMessages(opts.chatId, opts.count);
        this.allMessages = new Map([[opts.chatId, msgs]]);
        const last = msgs[msgs.length - 1];
        this.conversations = [
            {
                chatId: opts.chatId,
                type: 'contact',
                identity: 'ALICE001',
                displayName: 'Alice',
                color: 'olive',
                unreadCount: 0,
                totalMessageCount: msgs.length,
                pinned: false,
                archived: false,
                isTyping: false,
                lastMessagePreview: last?.text ?? '',
                lastMessageDirection: last?.direction,
                lastMessageStatus: 'read',
                lastActivityAt: last?.status.createdAt,
            },
        ];
        this.initialWindowCap = opts.initialWindowCap ?? 35;
        this.olderWindowCap = opts.olderWindowCap ?? 35;
        this.olderDelayMs = opts.olderDelayMs ?? 0;
    }

    public emit(ev: RuntimeEvent): void {
        for (const fn of this._listeners) fn(ev);
    }

    public getStatus() {
        return { state: 'ready' as const, connected: true, ready: true, pinsLoaded: true, pinCount: 4, identity: 'ALEX0001' };
    }

    public async listConversations() {
        return this.conversations.map((c) => ({ ...c }));
    }

    public async getConversation(chatId: string) {
        return this.conversations.find((c) => c.chatId === chatId) ?? null;
    }

    public async getMessages(chatId: string, opts: { readonly before?: string; readonly limit: number }) {
        this.getMessagesCalls.push({ chatId, before: opts.before, limit: opts.limit });
        const list = this.allMessages.get(chatId) ?? [];
        if (opts.before) {
            if (this.olderDelayMs > 0) {
                await new Promise((r) => setTimeout(r, this.olderDelayMs));
            }
            const idx = list.findIndex((m) => m.id === opts.before);
            if (idx <= 0) return [];
            const cap = Math.min(opts.limit, this.olderWindowCap);
            return list.slice(Math.max(0, idx - cap), idx).map((m) => ({ ...m, status: { ...m.status } }));
        }
        const cap = Math.min(opts.limit, this.initialWindowCap);
        return list.slice(-cap).map((m) => ({ ...m, status: { ...m.status } }));
    }

    public async sendTextMessage(chatId: string, input: { readonly text: string }) {
        const list = this.allMessages.get(chatId) ?? [];
        const nextOrd = (list[list.length - 1]?.ordinal ?? 0) + 1;
        const id = String(1_000_000 + nextOrd);
        const now = new Date().toISOString();
        list.push({
            id,
            chatId,
            ordinal: nextOrd,
            kind: 'regular',
            direction: 'outbound',
            sender: { type: 'self', identity: 'ALEX0001', name: 'Alex' },
            text: input.text,
            status: { createdAt: now, sentAt: now },
        });
        this.allMessages.set(chatId, list);
        return { threemaMsgId: id };
    }

    public async sendFileMessage() {
        return { threemaMsgId: 'file-1' };
    }

    public async markRead() {
        return undefined;
    }

    public async getMedia() {
        return null;
    }

    public async getAvatar() {
        return null;
    }

    public onEvent(listener: (ev: RuntimeEvent) => void) {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }

    public async close() {
        this._listeners.clear();
    }
}

describe('Server MessageHistoryCache (read-ahead, RAM hits, hasMore accuracy)', () => {
    it('warms older history in background and serves subsequent before-pages from RAM with zero runtime calls', async () => {
        const chatId = 'contact:ALICE001';
        const runtime = new PaginatedMockRuntime({ chatId, count: 160, initialWindowCap: 35, olderWindowCap: 35 });
        const cache = new MessageHistoryCache(runtime);

        try {
            // Initial latest fetch returns Threema's 35-message window immediately with hasMore=true
            const p0 = await cache.getPage(chatId, { limit: 60 });
            assert.equal(p0.messages.length, 35);
            assert.equal(p0.hasMore, true);
            assert.equal(p0.messages[0]!.ordinal, 126);
            assert.equal(p0.messages[p0.messages.length - 1]!.ordinal, 160);

            // Allow background read-ahead to warm ~3 older windows into RAM
            await new Promise((r) => setTimeout(r, 40));
            assert.ok(cache.getCachedCount(chatId) >= 120, `expected >=120 cached, got ${cache.getCachedCount(chatId)}`);

            const callsBeforePage1 = runtime.getMessagesCalls.length;
            const p1 = await cache.getPage(chatId, { before: p0.messages[0]!.id, limit: 60 });
            assert.equal(p1.messages.length, 60);
            assert.equal(p1.messages[0]!.ordinal, 66);
            assert.equal(p1.messages[p1.messages.length - 1]!.ordinal, 125);
            assert.equal(p1.hasMore, true);
            // Served straight from warmed RAM with ZERO synchronous runtime wait!
            assert.equal(runtime.getMessagesCalls.length, callsBeforePage1);

            // Drain to the very beginning -> hasMore flips false
            const p2 = await cache.getPage(chatId, { before: p1.messages[0]!.id, limit: 60 });
            assert.equal(p2.messages.length, 60);
            assert.equal(p2.messages[0]!.ordinal, 6);
            assert.equal(p2.hasMore, true);

            const p3 = await cache.getPage(chatId, { before: p2.messages[0]!.id, limit: 60 });
            assert.equal(p3.messages.length, 5);
            assert.equal(p3.messages[0]!.ordinal, 1);
            assert.equal(p3.hasMore, false);
        } finally {
            cache.close();
        }
    });

    it('terminates cleanly when a mock runtime ignores before cursors', async () => {
        const chatId = 'contact:ALICE001';
        const fixed = makeMessages(chatId, 5);
        let calls = 0;
        const dumbRuntime: ThreemaRuntime = {
            getStatus: () => ({ state: 'ready', connected: true, ready: true, pinsLoaded: true, pinCount: 1 }),
            listConversations: async () => [],
            getConversation: async () => null,
            getMessages: async () => {
                calls++;
                return fixed;
            },
            sendTextMessage: async () => ({ threemaMsgId: 'x' }),
            sendFileMessage: async () => ({ threemaMsgId: 'y' }),
            markRead: async () => undefined,
            getMedia: async () => null,
            onEvent: () => () => undefined,
            close: async () => undefined,
        };
        const cache = new MessageHistoryCache(dumbRuntime, { readAheadEnabled: false });
        try {
            const p0 = await cache.getPage(chatId, { limit: 60 });
            assert.equal(p0.messages.length, 5);
            const p1 = await cache.getPage(chatId, { before: p0.messages[0]!.id, limit: 60 });
            assert.equal(p1.messages.length, 0);
            assert.equal(p1.hasMore, false);
            assert.equal(calls, 2);
        } finally {
            cache.close();
        }
    });
});

describe('Client MessageHistoryStore (merge-never-clobber, gap detection, prefetch, trim)', () => {
    it('preserves scrolled-up history on latest refresh, detects offline gaps, and warms/drains cleanly', async () => {
        const chatId = 'contact:ALICE001';
        const all = makeMessages(chatId, 200);
        const store = new MessageHistoryStore({ enableIdb: false });

        // Initial load: newest 60 (141..200)
        store.applyLatestPage(chatId, all.slice(140, 200), { hasMore: true });
        assert.equal(store.getRendered(chatId).length, 60);
        assert.equal(store.getReadyOlderCount(chatId), 0);

        // Prefetch 2 pages in background (21..140 -> 120 older msgs warm in readyOlder)
        let fetchCount = 0;
        const fetcher = async (_cid: string, cursor: string, pageSize: number) => {
            fetchCount++;
            const idx = all.findIndex((m) => m.id === cursor);
            const slice = idx > 0 ? all.slice(Math.max(0, idx - pageSize), idx) : [];
            return { messages: slice, hasMore: idx - slice.length > 0 };
        };
        await Promise.all([
            store.ensurePrefetched(chatId, fetcher, { targetBuffer: 120, pageSize: 60, maxHops: 2 }),
            store.ensurePrefetched(chatId, fetcher, { targetBuffer: 120, pageSize: 60, maxHops: 2 }),
        ]);
        assert.equal(fetchCount, 2, 'concurrent ensurePrefetched calls must coalesce');
        assert.equal(store.getReadyOlderCount(chatId), 120);

        // Drain 45 older messages synchronously
        const batch = store.drainOlderBatch(chatId, 45);
        assert.equal(batch.length, 45);
        assert.equal(batch[0]!.ordinal, 96);
        assert.equal(batch[44]!.ordinal, 140);
        assert.equal(store.getRendered(chatId).length, 105);
        assert.equal(store.getReadyOlderCount(chatId), 75);

        // Live WS refresh arrives with message #201 -> MUST merge without wiping messages 96..140!
        const msg201: MessageRecord = {
            ...all[199]!,
            id: String(1_000_201),
            ordinal: 201,
            text: 'Neue Live-Nachricht!',
        };
        store.applyLatestPage(chatId, [...all.slice(141, 200), msg201], { hasMore: true });
        assert.equal(store.getRendered(chatId).length, 106);
        assert.equal(store.getRendered(chatId)[0]!.ordinal, 96);
        assert.equal(store.getRendered(chatId)[105]!.ordinal, 201);
        assert.equal(store.getReadyOlderCount(chatId), 75);

        // Trim back to tail (keep 60) -> older rendered messages return to readyOlder warm buffer
        assert.equal(store.trimRenderedToTail(chatId, 60), true);
        assert.equal(store.getRendered(chatId).length, 60);
        assert.equal(store.getReadyOlderCount(chatId), 75 + 46);

        // Disconnected gap test: 100 brand-new messages arrive offline with zero overlap -> resets cleanly
        const futureMsgs = makeMessages(chatId, 60, 500);
        const res = store.applyLatestPage(chatId, futureMsgs, { hasMore: true });
        assert.equal(res.reset, true);
        assert.equal(store.getRendered(chatId).length, 60);
        assert.equal(store.getRendered(chatId)[0]!.ordinal, 500);
        assert.equal(store.getReadyOlderCount(chatId), 0);

        store.wipe();
        assert.equal(store.getRendered(chatId).length, 0);
    });
});

describe('WebGUI infinite scroll-up, anchor stability, zero-button UX, and local cache (Chromium)', () => {
    it('scrolls smoothly through 420 messages under simulated latency with 0px anchor drift, WS resilience, and IDB persistence', async () => {
        const pwPath =
            process.env.PLAYWRIGHT_CORE ||
            path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { chromium } = require(pwPath) as { chromium: { launch: (opts: unknown) => Promise<any> } };

        const chatId = 'contact:ALICE001';
        const runtime = new PaginatedMockRuntime({
            chatId,
            count: 420,
            initialWindowCap: 35,
            olderWindowCap: 35,
            olderDelayMs: 60,
        });
        const meta = new CoreMetaStore(':memory:');
        const token = 'scroll-e2e-webgui-token-12345678';
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [{ id: 'webgui', scope: 'webgui', tokenSha256Hex: sha256Hex(token) }],
        });
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime,
            webDir: path.join(repoRoot, 'web'),
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        });
        const addr = await server.start();
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const browser = await chromium.launch({
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-proxy-server'],
        });

        try {
            const context = await browser.newContext({
                viewport: { width: 393, height: 852 },
                hasTouch: true,
                isMobile: true,
            });
            const page = await context.newPage();
            const pageErrors: string[] = [];
            page.on('pageerror', (err: Error) => pageErrors.push(err.message));

            await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#token-input', { state: 'visible', timeout: 10000 });
            await page.fill('#token-input', token);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row');

            // 1. Legacy "Ältere laden" button MUST be gone
            assert.equal(await page.locator('#load-older-btn').count(), 0);

            // 2. Open Alice's 420-message chat
            await page.click(`.chat-row[data-chat-id="${chatId}"]`);
            await page.waitForSelector('#messages-scroll .msg-row:not(.cv-auto)');

            // Give predictive prefetch a moment to warm older pages into RAM before scrolling
            await page.waitForTimeout(450);

            const initialSnap = await page.evaluate(() => {
                const el = document.getElementById('messages-scroll')!;
                const rows = Array.from(el.querySelectorAll('.msg-row'));
                const cvCount = rows.filter((r) => r.classList.contains('cv-auto')).length;
                const lastCv = rows[rows.length - 1]?.classList.contains('cv-auto') ?? false;
                return {
                    count: rows.length,
                    cvCount,
                    lastCv,
                    nearBottom: el.scrollHeight - el.scrollTop - el.clientHeight < 90,
                };
            });
            assert.ok(initialSnap.count >= 35, `expected >=35 initial rows, got ${initialSnap.count}`);
            assert.equal(initialSnap.nearBottom, true, 'chat must start scrolled to bottom');
            assert.equal(initialSnap.lastCv, false, 'above-the-fold newest row must not have content-visibility: auto');
            assert.ok(initialSnap.cvCount > 0, 'older off-screen rows should use content-visibility: auto');

            // 3. Scroll smoothly upward all the way to message #1, checking anchor stability on every prepend
            let maxAnchorDriftPx = 0;
            let prependEvents = 0;

            for (let step = 0; step < 75; step++) {
                const before = await page.evaluate(() => {
                    const el = document.getElementById('messages-scroll')!;
                    const rectTop = el.getBoundingClientRect().top;
                    const rows = Array.from(el.querySelectorAll('.msg-row'));
                    const firstId = rows[0]?.getAttribute('data-message-id') ?? null;
                    let anchorId: string | null = null;
                    let anchorTop = 0;
                    for (const r of rows) {
                        const br = r.getBoundingClientRect();
                        if (br.bottom > rectTop + 2) {
                            anchorId = r.getAttribute('data-message-id');
                            anchorTop = br.top;
                            break;
                        }
                    }
                    const nextTop = Math.max(0, el.scrollTop - Math.round(el.clientHeight * 0.85));
                    const scrollDelta = el.scrollTop - nextTop;
                    el.scrollTop = nextTop;
                    return { count: rows.length, firstId, anchorId, anchorTop, scrollDelta };
                });

                await page.waitForTimeout(80);

                const after = await page.evaluate((anchorId: string | null) => {
                    const el = document.getElementById('messages-scroll')!;
                    const rows = Array.from(el.querySelectorAll('.msg-row'));
                    const anchorEl = anchorId ? el.querySelector(`.msg-row[data-message-id="${anchorId}"]`) : null;
                    const anchorTopAfter = anchorEl ? anchorEl.getBoundingClientRect().top : null;
                    const topInd = document.getElementById('history-top-indicator');
                    return {
                        count: rows.length,
                        firstId: rows[0]?.getAttribute('data-message-id') ?? null,
                        anchorTopAfter,
                        scrollTop: el.scrollTop,
                        topState: topInd?.dataset.state ?? null,
                        topHidden: topInd?.hidden ?? true,
                    };
                }, before.anchorId);

                if (after.count > before.count && before.anchorId && after.anchorTopAfter !== null) {
                    prependEvents++;
                    // Expected visual shift of the anchor is purely our intentional upward scrollDelta (+scrollDelta downwards on screen)
                    const expectedTop = before.anchorTop + before.scrollDelta;
                    const drift = Math.abs(after.anchorTopAfter - expectedTop);
                    if (drift > maxAnchorDriftPx) maxAnchorDriftPx = drift;
                }

                // Mid-scroll test: inject a live WS message while scrolled far up -> history must NOT be wiped!
                if (step === 6 && after.count > 120) {
                    const countBeforeWs = after.count;
                    const firstBeforeWs = after.firstId;
                    const list = runtime.allMessages.get(chatId)!;
                    const nextOrd = list[list.length - 1]!.ordinal + 1;
                    const newMsg: MessageRecord = {
                        ...list[list.length - 1]!,
                        id: String(1_000_000 + nextOrd),
                        ordinal: nextOrd,
                        direction: 'inbound',
                        text: 'Eingehende Nachricht während du oben liest!',
                    };
                    list.push(newMsg);
                    runtime.emit({
                        type: 'message.received',
                        chatId,
                        dedupeKey: `e2e:${newMsg.id}`,
                        payload: { chatId, messageId: newMsg.id, direction: 'inbound' },
                    });
                    await page.waitForTimeout(220);
                    const afterWs = await page.evaluate(() => {
                        const rows = Array.from(document.querySelectorAll('#messages-scroll .msg-row'));
                        const btn = document.getElementById('scroll-bottom-btn');
                        return {
                            count: rows.length,
                            firstId: rows[0]?.getAttribute('data-message-id') ?? null,
                            btnHidden: btn?.hidden ?? true,
                            btnText: btn?.textContent ?? '',
                        };
                    });
                    assert.ok(afterWs.count >= countBeforeWs + 1, `WS update must not drop scrolled-up messages (${afterWs.count} < ${countBeforeWs + 1})`);
                    assert.equal(afterWs.firstId, firstBeforeWs, 'WS update must preserve oldest rendered message');
                    assert.equal(afterWs.btnHidden, false, 'scroll-bottom button must appear for new message below');
                    assert.ok(afterWs.btnText.includes('Neue Nachrichten'));
                }

                if (after.firstId === '1000001' && after.topState === 'start') {
                    break;
                }
            }

            const finalState = await page.evaluate(() => {
                const rows = Array.from(document.querySelectorAll('#messages-scroll .msg-row'));
                const pills = Array.from(document.querySelectorAll('#messages-scroll .date-pill')).map((p) => p.textContent);
                const uniquePills = new Set(pills);
                const topInd = document.getElementById('history-top-indicator');
                return {
                    count: rows.length,
                    firstId: rows[0]?.getAttribute('data-message-id') ?? null,
                    duplicatePills: pills.length - uniquePills.size,
                    topState: topInd?.dataset.state ?? null,
                    topText: topInd?.textContent ?? '',
                };
            });

            assert.equal(finalState.firstId, '1000001', `should reach message #1 automatically, stopped at ${finalState.firstId}`);
            assert.ok(finalState.count >= 420, `expected >=420 rendered messages, got ${finalState.count}`);
            assert.equal(finalState.duplicatePills, 0, 'must never emit duplicate date pills at prepend boundaries');
            assert.equal(finalState.topState, 'start', 'must show start-of-conversation indicator at top');
            assert.ok(prependEvents >= 3, `expected multiple automatic prepends, saw ${prependEvents}`);
            assert.ok(
                maxAnchorDriftPx <= 2.5,
                `expected <=2.5px anchor drift on prepend, measured ${maxAnchorDriftPx.toFixed(2)}px`,
            );

            // 4. Jump-to-bottom button trims DOM cleanly back to tail while keeping history warm
            await page.click('#scroll-bottom-btn');
            await page.waitForTimeout(80);
            const afterTrim = await page.evaluate(() => {
                const el = document.getElementById('messages-scroll')!;
                return {
                    count: el.querySelectorAll('.msg-row').length,
                    nearBottom: el.scrollHeight - el.scrollTop - el.clientHeight < 90,
                };
            });
            assert.equal(afterTrim.nearBottom, true);
            assert.ok(afterTrim.count <= 105, `jump-to-bottom should trim DOM to tail, got ${afterTrim.count}`);

            // 5. Wait for debounced IndexedDB save, then reload page and confirm IndexedDB warm cache exists
            await page.waitForTimeout(500);
            const idbCount = await page.evaluate(async () => {
                return await new Promise<number>((resolve) => {
                    const req = indexedDB.open('threema-msg-history-v1', 1);
                    req.onsuccess = () => {
                        const db = req.result;
                        const tx = db.transaction('chats', 'readonly');
                        const getReq = tx.objectStore('chats').get('contact:ALICE001');
                        getReq.onsuccess = () => {
                            const rec = getReq.result as { messages?: unknown[] } | undefined;
                            db.close();
                            resolve(rec?.messages?.length ?? 0);
                        };
                        getReq.onerror = () => {
                            db.close();
                            resolve(0);
                        };
                    };
                    req.onerror = () => resolve(0);
                });
            });
            assert.ok(idbCount >= 200, `expected >=200 messages persisted in IndexedDB warm cache, got ${idbCount}`);

            assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`);
        } finally {
            await browser.close();
            await server.close();
            meta.close();
        }
    });

    it('reveals cached readyOlder messages and jumps to quoted older messages without overshooting', async () => {
        const chatId = 'contact:ALICE001';
        const all = makeMessages(chatId, 180);
        const unitStore = new MessageHistoryStore({ enableIdb: false });
        unitStore.applyLatestPage(chatId, all.slice(120, 180), { hasMore: true });
        unitStore.applyOlderPage(chatId, all.slice(60, 120), { hasMore: true, cursorId: all[120]!.id });

        // Target #85 is in readyOlder -> revealCachedMessage moves #73..#120 contiguously into rendered
        const rev = unitStore.revealCachedMessage(chatId, all[84]!.id, { contextBefore: 12 });
        assert.equal(rev.found, 'readyOlder');
        assert.equal(unitStore.getRendered(chatId)[0]!.ordinal, 73);
        assert.equal(unitStore.getRendered(chatId).at(-1)!.ordinal, 180);

        // applyContextWindow handles both overlapping and disjoint windows cleanly
        const ctxOverlap = unitStore.applyContextWindow(chatId, all.slice(40, 80), all[50]!.id, { contextBefore: 5 });
        assert.equal(ctxOverlap.applied, true);
        assert.equal(ctxOverlap.disjoint, false);
        assert.ok(unitStore.getRendered(chatId).some((m: MessageRecord) => m.id === all[50]!.id));

        const ctxDisjoint = unitStore.applyContextWindow(chatId, all.slice(0, 20), all[8]!.id, { contextBefore: 5 });
        assert.equal(ctxDisjoint.applied, true);
        assert.equal(ctxDisjoint.disjoint, true);
        assert.equal(unitStore.getRendered(chatId).length, 20);

        // Real Chromium E2E test reproducing tall messages + cv-auto placeholders + quote click from bottom
        let chromium: {
            launch: (opts: { headless: boolean; args: string[] }) => Promise<{
                newContext: (opts: Record<string, unknown>) => Promise<{
                    newPage: () => Promise<any>;
                }>;
                close: () => Promise<void>;
            }>;
        };
        try {
            const pwPath = path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright');
            ({ chromium } = require(pwPath));
        } catch {
            return;
        }

        const runtime = new PaginatedMockRuntime({
            chatId,
            count: 180,
            initialWindowCap: 60,
            olderWindowCap: 60,
            olderDelayMs: 10,
        });
        const msgs = runtime.allMessages.get(chatId)!;
        // Make intermediate rows much taller than 4.2rem (67px) intrinsic placeholder size (multi-line + media)
        for (let i = 0; i < msgs.length - 2; i++) {
            if (i % 2 === 0) {
                msgs[i] = {
                    ...msgs[i]!,
                    text: Array.from({ length: 7 }, (_, l) => `Zeile ${l + 1} von Nachricht #${msgs[i]!.ordinal}`).join('\n'),
                };
            }
        }
        // Message #95 (yesterday's MP3, initially outside rendered 121..180!)
        msgs[94] = {
            ...msgs[94]!,
            text: undefined,
            file: {
                type: 'file',
                name: 'Rackplatznot-Episode-4.mp3',
                mediaType: 'audio/mpeg',
                sizeInBytes: 8_391_680,
                syncState: 'synced',
            },
        };
        // Message #179 quotes rendered offscreen cv-auto message #138
        msgs[178] = {
            ...msgs[178]!,
            text: 'Antwort auf Nachricht #138',
            quotedMessageId: msgs[137]!.id,
            quote: {
                id: msgs[137]!.id,
                senderName: 'Alex',
                text: 'Zeile 1 von Nachricht #138',
            },
        };
        // Message #180 quotes yesterday's MP3 #95
        msgs[179] = {
            ...msgs[179]!,
            text: 'Erstes Drittel mega!',
            quotedMessageId: msgs[94]!.id,
            quote: {
                id: msgs[94]!.id,
                senderName: 'Alex',
                fileType: 'file',
                fileName: 'Rackplatznot-Episode-4.mp3',
            },
        };

        const meta = new CoreMetaStore(':memory:');
        const token = 'quote-jump-e2e-token-12345678';
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [{ id: 'webgui', scope: 'webgui', tokenSha256Hex: sha256Hex(token) }],
        });
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime,
            webDir: path.join(repoRoot, 'web'),
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        });
        const addr = await server.start();
        const browser = await chromium.launch({
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-proxy-server'],
        });

        try {
            const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
            const page = await context.newPage();
            await page.goto(`http://127.0.0.1:${addr.port}`, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#token-input', { state: 'visible', timeout: 10000 });
            await page.fill('#token-input', token);
            await page.click('#login-submit');
            await page.waitForSelector(`.chat-row[data-chat-id="${chatId}"]`);
            await page.click(`.chat-row[data-chat-id="${chatId}"]`);
            await page.waitForSelector(`.msg-row[data-message-id="${msgs[179]!.id}"] button.bubble-quote`);
            await page.waitForTimeout(250);

            // 1. Click quote to off-screen cv-auto message #138
            await page.click(`.msg-row[data-message-id="${msgs[178]!.id}"] button.bubble-quote`);
            await page.waitForSelector(`.msg-row[data-message-id="${msgs[137]!.id}"].is-highlighted`, { timeout: 5000 });

            const align138 = await page.evaluate((targetId: string) => {
                const scroller = document.getElementById('messages-scroll')!;
                const target = scroller.querySelector(`.msg-row[data-message-id="${targetId}"]`)!;
                const sRect = scroller.getBoundingClientRect();
                const tRect = target.getBoundingClientRect();
                const viewCenter = sRect.top + sRect.height / 2;
                const targetCenter = tRect.top + tRect.height / 2;
                return {
                    deltaFromCenterPx: Math.abs(targetCenter - viewCenter),
                    fullyVisible: tRect.top >= sRect.top && tRect.bottom <= sRect.bottom,
                };
            }, msgs[137]!.id);
            assert.equal(align138.fullyVisible, true, 'quoted message #138 must be visible inside viewport');
            assert.ok(
                align138.deltaFromCenterPx <= 60,
                `quoted message #138 should land centered (<=60px), got ${align138.deltaFromCenterPx.toFixed(1)}px`,
            );

            // 2. Return to bottom, then click quote to yesterday's MP3 (#95, outside initial 60 rendered rows!)
            await page.click('#scroll-bottom-btn');
            await page.waitForTimeout(100);
            await page.click(`.msg-row[data-message-id="${msgs[179]!.id}"] button.bubble-quote`);
            await page.waitForSelector(`.msg-row[data-message-id="${msgs[94]!.id}"].is-highlighted`, { timeout: 5000 });

            const align95 = await page.evaluate((targetId: string) => {
                const scroller = document.getElementById('messages-scroll')!;
                const target = scroller.querySelector(`.msg-row[data-message-id="${targetId}"]`)!;
                const hasInlineAudio = Boolean(target.querySelector('audio.bubble-audio-player'));
                const sRect = scroller.getBoundingClientRect();
                const tRect = target.getBoundingClientRect();
                const viewCenter = sRect.top + sRect.height / 2;
                const targetCenter = tRect.top + tRect.height / 2;
                const ids = Array.from(scroller.querySelectorAll('.msg-row')).map((r) =>
                    Number(r.getAttribute('data-message-id')),
                );
                let contiguous = true;
                for (let i = 1; i < ids.length; i++) {
                    if (ids[i]! !== ids[i - 1]! + 1) contiguous = false;
                }
                return {
                    deltaFromCenterPx: Math.abs(targetCenter - viewCenter),
                    fullyVisible: tRect.top >= sRect.top && tRect.bottom <= sRect.bottom,
                    hasInlineAudio,
                    contiguous,
                    lastRenderedId: ids[ids.length - 1],
                };
            }, msgs[94]!.id);

            assert.equal(align95.fullyVisible, true, 'quoted MP3 message #95 must land visible inside viewport');
            assert.equal(align95.hasInlineAudio, true, 'quoted MP3 message #95 must render inline audio player');
            assert.equal(align95.contiguous, true, 'rendered message sequence down to bottom must stay gap-free');
            assert.equal(align95.lastRenderedId, Number(msgs[179]!.id));
            assert.ok(
                align95.deltaFromCenterPx <= 60,
                `quoted MP3 message #95 must land centered without overshooting, got ${align95.deltaFromCenterPx.toFixed(1)}px`,
            );
        } finally {
            await browser.close();
            await server.close();
            meta.close();
        }
    });
});
