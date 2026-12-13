import type { MessageRecord, ThreemaRuntime } from './runtime-types.ts';

export interface MessagePageResult {
    readonly messages: MessageRecord[];
    readonly hasMore: boolean;
}

export interface MessageHistoryCacheOptions {
    readonly maxChats?: number;
    readonly maxMessagesPerChat?: number;
    readonly readAheadPages?: number;
    readonly readAheadEnabled?: boolean;
}

interface CachedChatHistory {
    readonly chatId: string;
    messages: MessageRecord[];
    idSet: Set<string>;
    reachedStart: boolean;
    lastAccessMs: number;
    inFlightOlder: Promise<number> | null;
    warmScheduled: boolean;
}

const DEFAULT_MAX_CHATS = 32;
const DEFAULT_MAX_MESSAGES_PER_CHAT = 2000;
const DEFAULT_READ_AHEAD_TARGET = 120;
const MAX_SYNC_OLDER_HOPS = 4;
const MAX_WARM_HOPS = 3;

function compareMessages(a: MessageRecord, b: MessageRecord): number {
    const ordDiff = Number(a.ordinal) - Number(b.ordinal);
    if (ordDiff !== 0) return ordDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Bounded per-chat in-memory message history cache with serialized background read-ahead.
 *
 * Design goals:
 * - Latest queries (`before === undefined`) always read fresh from `runtime.getMessages()`
 *   and merge into cached history without discarding older pages.
 * - Older queries (`before !== undefined`) serve immediately from RAM when warmed (<1ms),
 *   and proactively read ahead asynchronously after responding so subsequent upward
 *   scrolls never wait on Threema's viewport expansion.
 * - Safe against mock or bounded runtimes that ignore `before` (detects zero newly
 *   discovered older IDs and terminates cleanly with `reachedStart = true`).
 */
export class MessageHistoryCache {
    private readonly _runtime: ThreemaRuntime;
    private readonly _maxChats: number;
    private readonly _maxMessagesPerChat: number;
    private readonly _readAheadEnabled: boolean;
    private readonly _chats = new Map<string, CachedChatHistory>();
    private _closed = false;

    public constructor(runtime: ThreemaRuntime, options: MessageHistoryCacheOptions = {}) {
        this._runtime = runtime;
        this._maxChats = Math.max(1, options.maxChats ?? DEFAULT_MAX_CHATS);
        this._maxMessagesPerChat = Math.max(100, options.maxMessagesPerChat ?? DEFAULT_MAX_MESSAGES_PER_CHAT);
        this._readAheadEnabled = options.readAheadEnabled ?? true;
    }

    public close(): void {
        this._closed = true;
        this._chats.clear();
    }

    public invalidate(chatId: string): void {
        this._chats.delete(chatId);
    }

    public removeMessage(chatId: string, messageId: string): void {
        const entry = this._chats.get(chatId);
        if (!entry || !entry.idSet.has(messageId)) return;
        entry.messages = entry.messages.filter((m) => m.id !== messageId);
        entry.idSet.delete(messageId);
    }

    public getCachedCount(chatId: string): number {
        return this._chats.get(chatId)?.messages.length ?? 0;
    }

    public async getPage(
        chatId: string,
        opts: { readonly before?: string; readonly limit: number },
    ): Promise<MessagePageResult> {
        const limit = opts.limit;
        const entry = this._getOrCreateEntry(chatId);

        if (opts.before === undefined) {
            const fetched = await this._runtime.getMessages(chatId, { limit });
            this._mergeIntoEntry(entry, fetched);
            if (fetched.length === 0 && entry.messages.length === 0) {
                entry.reachedStart = true;
            }
            const slice = entry.messages.slice(-limit);
            const hasMore = entry.messages.length > slice.length || (!entry.reachedStart && slice.length > 0);
            if (this._shouldScheduleWarm(entry, slice[0]?.id, Math.max(limit * 2, DEFAULT_READ_AHEAD_TARGET))) {
                this._scheduleWarm(entry, Math.max(limit * 2, DEFAULT_READ_AHEAD_TARGET));
            }
            return { messages: slice, hasMore };
        }

        const beforeId = opts.before;
        let idx = entry.messages.findIndex((m) => m.id === beforeId);
        let availableOlder = idx >= 0 ? idx : 0;

        // If cursor is missing or we don't have enough older messages buffered yet, fetch synchronously up to hop cap.
        let hops = 0;
        while (availableOlder < limit && !entry.reachedStart && hops < MAX_SYNC_OLDER_HOPS) {
            hops++;
            const cursor = idx >= 0 && entry.messages.length > 0 ? entry.messages[0]!.id : beforeId;
            const added = await this._fetchOlderStep(entry, cursor, Math.max(limit, 60));
            idx = entry.messages.findIndex((m) => m.id === beforeId);
            availableOlder = idx >= 0 ? idx : 0;
            if (added === 0) {
                break;
            }
        }

        let slice: MessageRecord[];
        let hasOlderInCache = false;
        if (idx >= 0) {
            const start = Math.max(0, idx - limit);
            slice = entry.messages.slice(start, idx);
            hasOlderInCache = start > 0;
        } else {
            // Cursor wasn't in our known list (e.g., caller passed a message ID outside cached range)
            const direct = await this._runtime.getMessages(chatId, { before: beforeId, limit });
            const filtered = direct.filter((m) => m.id !== beforeId);
            this._mergeIntoEntry(entry, filtered);
            const sorted = [...filtered].sort(compareMessages);
            slice = sorted.slice(-limit);
            if (slice.length === 0) {
                entry.reachedStart = true;
            }
        }

        const hasMore = hasOlderInCache || (!entry.reachedStart && slice.length > 0);
        if (this._shouldScheduleWarm(entry, slice[0]?.id, Math.max(limit * 2, DEFAULT_READ_AHEAD_TARGET))) {
            this._scheduleWarm(entry, Math.max(limit * 2, DEFAULT_READ_AHEAD_TARGET));
        }

        return { messages: slice, hasMore };
    }

    private _getOrCreateEntry(chatId: string): CachedChatHistory {
        const existing = this._chats.get(chatId);
        if (existing) {
            existing.lastAccessMs = Date.now();
            return existing;
        }
        if (this._chats.size >= this._maxChats) {
            let oldestKey: string | undefined;
            let oldestTs = Infinity;
            for (const [k, v] of this._chats) {
                if (v.lastAccessMs < oldestTs) {
                    oldestTs = v.lastAccessMs;
                    oldestKey = k;
                }
            }
            if (oldestKey !== undefined) {
                this._chats.delete(oldestKey);
            }
        }
        const created: CachedChatHistory = {
            chatId,
            messages: [],
            idSet: new Set<string>(),
            reachedStart: false,
            lastAccessMs: Date.now(),
            inFlightOlder: null,
            warmScheduled: false,
        };
        this._chats.set(chatId, created);
        return created;
    }

    private _mergeIntoEntry(entry: CachedChatHistory, incoming: readonly MessageRecord[]): number {
        if (incoming.length === 0) return 0;
        const oldestBeforeMerge = entry.messages.length > 0 ? Number(entry.messages[0]!.ordinal) : Infinity;
        let newlyAddedOlder = 0;

        const byId = new Map<string, MessageRecord>();
        for (const msg of entry.messages) {
            byId.set(msg.id, msg);
        }
        for (const msg of incoming) {
            const existed = byId.has(msg.id);
            if (!existed && Number(msg.ordinal) <= oldestBeforeMerge) {
                newlyAddedOlder++;
            }
            byId.set(msg.id, msg);
        }

        let merged = Array.from(byId.values()).sort(compareMessages);
        if (merged.length > this._maxMessagesPerChat) {
            merged = merged.slice(-this._maxMessagesPerChat);
            // Oldest tail was evicted to stay within memory bound -> start is no longer cached
            entry.reachedStart = false;
        }
        entry.messages = merged;
        entry.idSet = new Set(merged.map((m) => m.id));
        return newlyAddedOlder;
    }

    private async _fetchOlderStep(entry: CachedChatHistory, cursor: string, limit: number): Promise<number> {
        if (entry.inFlightOlder) {
            return await entry.inFlightOlder;
        }
        const task = (async (): Promise<number> => {
            if (this._closed) return 0;
            const fetched = await this._runtime.getMessages(entry.chatId, { before: cursor, limit });
            if (this._closed) return 0;

            const cursorRec = entry.messages.find((m) => m.id === cursor);
            const cursorOrd = cursorRec ? Number(cursorRec.ordinal) : Infinity;

            // Count only records strictly older than (or not yet known before) the cursor.
            // Guards against runtimes that ignore `before` or return overlapping windows.
            let strictlyNewOlder = 0;
            for (const msg of fetched) {
                if (msg.id === cursor) continue;
                if (!entry.idSet.has(msg.id) && Number(msg.ordinal) <= cursorOrd) {
                    strictlyNewOlder++;
                }
            }

            this._mergeIntoEntry(entry, fetched);

            if (strictlyNewOlder === 0) {
                const oldestId = entry.messages[0]?.id;
                if (oldestId === undefined || oldestId === cursor) {
                    entry.reachedStart = true;
                }
                return 0;
            }
            return strictlyNewOlder;
        })();

        entry.inFlightOlder = task;
        try {
            return await task;
        } finally {
            if (entry.inFlightOlder === task) {
                entry.inFlightOlder = null;
            }
        }
    }

    private _shouldScheduleWarm(entry: CachedChatHistory, oldestReturnedId: string | undefined, targetOlder: number): boolean {
        if (this._closed || !this._readAheadEnabled) return false;
        if (entry.reachedStart || entry.warmScheduled) return false;
        if (entry.messages.length === 0 || entry.messages.length >= this._maxMessagesPerChat) return false;
        if (!oldestReturnedId) return false;
        const idx = entry.messages.findIndex((m) => m.id === oldestReturnedId);
        const olderInRam = idx >= 0 ? idx : 0;
        return olderInRam < targetOlder;
    }

    private _scheduleWarm(entry: CachedChatHistory, targetOlder: number): void {
        entry.warmScheduled = true;
        setImmediate(() => {
            entry.warmScheduled = false;
            void this._runWarm(entry, targetOlder).catch(() => undefined);
        });
    }

    private async _runWarm(entry: CachedChatHistory, targetOlder: number): Promise<void> {
        let hops = 0;
        let fetchedTotal = 0;
        while (
            !this._closed &&
            !entry.reachedStart &&
            hops < MAX_WARM_HOPS &&
            fetchedTotal < targetOlder &&
            entry.messages.length < this._maxMessagesPerChat
        ) {
            const oldest = entry.messages[0];
            if (!oldest) break;
            hops++;
            const added = await this._fetchOlderStep(entry, oldest.id, 60);
            if (added === 0) break;
            fetchedTotal += added;
        }
    }
}
