/**
 * Client-side message history cache & predictive prefetcher for Threema WebGUI.
 *
 * Guarantees:
 * - Instant reopen: hydrates recent history from RAM / IndexedDB (<= 400 msgs/chat, LRU 32 chats).
 * - Merge-never-clobber: live WS/latest refreshes update statuses & append new messages without
 *   wiping scrolled-up history, while detecting and discarding disconnected stale caches on gaps.
 * - Predictive read-ahead: keeps `readyOlder` warm in RAM ahead of the scroll top so upward
 *   scrolling prepends synchronously (<2ms) without waiting on network round-trips.
 * - Bounded concurrency: at most 1 in-flight older fetch per chat.
 * - Strict privacy hygiene: `wipe()` clears RAM and deletes the IndexedDB database on logout/401.
 */

const IDB_NAME = 'threema-msg-history-v1';
const IDB_VERSION = 1;
const IDB_STORE = 'chats';

const MAX_RAM_CHATS = 32;
const MAX_RAM_MESSAGES_PER_CHAT = 2000;
const MAX_IDB_CHATS = 24;
const MAX_IDB_MESSAGES_PER_CHAT = 400;
const IDB_WRITE_DEBOUNCE_MS = 350;

export const INITIAL_RENDER_COUNT = 60;
export const PREPEND_BATCH_SIZE = 45;
export const PREFETCH_TARGET_BUFFER = 120;
export const PREFETCH_PAGE_SIZE = 60;
export const TRIM_TAIL_KEEP_COUNT = 100;

export function compareMessages(a, b) {
  const ordDiff = Number(a?.ordinal ?? 0) - Number(b?.ordinal ?? 0);
  if (ordDiff !== 0) return ordDiff;
  const aid = String(a?.id ?? '');
  const bid = String(b?.id ?? '');
  return aid < bid ? -1 : aid > bid ? 1 : 0;
}

function normalizeAndSort(list) {
  const byId = new Map();
  for (const msg of list) {
    if (!msg || msg.id === undefined || msg.id === null) continue;
    byId.set(String(msg.id), msg);
  }
  return Array.from(byId.values()).sort(compareMessages);
}

export class MessageHistoryStore {
  #chats = new Map();
  #dbPromise = null;
  #dbInstance = null;
  #persistTimers = new Map();
  #wipeEpoch = 0;
  #enableIdb;

  constructor({ enableIdb = true } = {}) {
    this.#enableIdb = Boolean(enableIdb) && typeof indexedDB !== 'undefined';
  }

  #getOrCreate(chatId) {
    let entry = this.#chats.get(chatId);
    if (entry) {
      entry.lastTouchedAt = Date.now();
      return entry;
    }
    if (this.#chats.size >= MAX_RAM_CHATS) {
      let oldestKey = null;
      let oldestTs = Infinity;
      for (const [k, v] of this.#chats) {
        if (v.lastTouchedAt < oldestTs) {
          oldestTs = v.lastTouchedAt;
          oldestKey = k;
        }
      }
      if (oldestKey !== null) {
        this.#chats.delete(oldestKey);
      }
    }
    entry = {
      chatId,
      rendered: [],
      readyOlder: [],
      hasMoreRemote: true,
      fetchingOlder: null,
      hydratedFromIdb: false,
      lastTouchedAt: Date.now(),
    };
    this.#chats.set(chatId, entry);
    return entry;
  }

  #openDb() {
    if (!this.#enableIdb) return Promise.resolve(null);
    if (this.#dbPromise) return this.#dbPromise;
    const epoch = this.#wipeEpoch;
    this.#dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            const store = db.createObjectStore(IDB_STORE, { keyPath: 'chatId' });
            store.createIndex('updatedAt', 'updatedAt', { unique: false });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          if (epoch !== this.#wipeEpoch) {
            try {
              db.close();
            } catch {
              // ignore
            }
            resolve(null);
            return;
          }
          db.onversionchange = () => {
            try {
              db.close();
            } catch {
              // ignore
            }
            this.#dbInstance = null;
            this.#dbPromise = null;
          };
          this.#dbInstance = db;
          resolve(db);
        };
        req.onerror = () => {
          this.#dbPromise = null;
          resolve(null);
        };
        req.onblocked = () => {
          this.#dbPromise = null;
          resolve(null);
        };
      } catch {
        this.#dbPromise = null;
        resolve(null);
      }
    });
    return this.#dbPromise;
  }

  async hydrateChat(chatId, { initialWindowSize = INITIAL_RENDER_COUNT } = {}) {
    const entry = this.#getOrCreate(chatId);
    if (entry.rendered.length > 0 || entry.readyOlder.length > 0) {
      return entry.rendered;
    }
    if (entry.hydratedFromIdb || !this.#enableIdb) {
      entry.hydratedFromIdb = true;
      return entry.rendered;
    }
    const epoch = this.#wipeEpoch;
    const db = await this.#openDb();
    if (!db || epoch !== this.#wipeEpoch) {
      entry.hydratedFromIdb = true;
      return entry.rendered;
    }
    try {
      const record = await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const req = store.get(chatId);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
      });
      entry.hydratedFromIdb = true;
      if (epoch !== this.#wipeEpoch || !record || !Array.isArray(record.messages) || record.messages.length === 0) {
        return entry.rendered;
      }
      // Do not overwrite if a live network load already populated the chat while IDB was reading.
      if (entry.rendered.length > 0 || entry.readyOlder.length > 0) {
        return entry.rendered;
      }
      const sorted = normalizeAndSort(record.messages);
      const splitAt = Math.max(0, sorted.length - initialWindowSize);
      entry.readyOlder = sorted.slice(0, splitAt);
      entry.rendered = sorted.slice(splitAt);
      entry.hasMoreRemote = record.hasMoreRemote !== false;
      return entry.rendered;
    } catch {
      entry.hydratedFromIdb = true;
      return entry.rendered;
    }
  }

  getRendered(chatId) {
    return this.#chats.get(chatId)?.rendered ?? [];
  }

  getReadyOlderCount(chatId) {
    return this.#chats.get(chatId)?.readyOlder.length ?? 0;
  }

  getTotalCachedCount(chatId) {
    const entry = this.#chats.get(chatId);
    if (!entry) return 0;
    return entry.readyOlder.length + entry.rendered.length;
  }

  hasMoreAvailable(chatId) {
    const entry = this.#chats.get(chatId);
    if (!entry) return true;
    return entry.readyOlder.length > 0 || entry.hasMoreRemote;
  }

  hasMoreRemote(chatId) {
    return this.#chats.get(chatId)?.hasMoreRemote ?? true;
  }

  isFetchingOlder(chatId) {
    return Boolean(this.#chats.get(chatId)?.fetchingOlder);
  }

  getOldestKnownId(chatId) {
    const entry = this.#chats.get(chatId);
    if (!entry) return null;
    if (entry.readyOlder.length > 0) return String(entry.readyOlder[0].id);
    if (entry.rendered.length > 0) return String(entry.rendered[0].id);
    return null;
  }

  /**
   * Merge a latest-page fetch into the chat without dropping scrolled-up history.
   * Detects disconnected stale caches (when >pageSize messages arrived offline) and resets cleanly.
   */
  applyLatestPage(chatId, incoming, { hasMore, initialWindowSize = INITIAL_RENDER_COUNT } = {}) {
    const entry = this.#getOrCreate(chatId);
    const cleanIncoming = normalizeAndSort(Array.isArray(incoming) ? incoming : []);

    if (cleanIncoming.length === 0) {
      if (entry.rendered.length === 0 && entry.readyOlder.length === 0) {
        entry.hasMoreRemote = false;
      }
      return { rendered: entry.rendered, reset: false };
    }

    const hadRendered = entry.rendered.length > 0;
    let reset = false;

    if (!hadRendered && entry.readyOlder.length === 0) {
      const splitAt = Math.max(0, cleanIncoming.length - initialWindowSize);
      entry.readyOlder = cleanIncoming.slice(0, splitAt);
      entry.rendered = cleanIncoming.slice(splitAt);
      if (typeof hasMore === 'boolean') {
        entry.hasMoreRemote = hasMore;
      }
      reset = true;
    } else {
      // Gap check: if cached history is completely older than incoming with zero ID overlap,
      // messages arrived while offline that exceed the page size -> discard stale cache to avoid a silent gap.
      const existingAll = [...entry.readyOlder, ...entry.rendered];
      const existingNewest = existingAll[existingAll.length - 1];
      const existingIds = new Set(existingAll.map((m) => String(m.id)));
      const hasOverlap = cleanIncoming.some((m) => existingIds.has(String(m.id)));
      const incomingOldest = cleanIncoming[0];

      if (!hasOverlap && existingNewest && compareMessages(incomingOldest, existingNewest) > 0) {
        const splitAt = Math.max(0, cleanIncoming.length - initialWindowSize);
        entry.readyOlder = cleanIncoming.slice(0, splitAt);
        entry.rendered = cleanIncoming.slice(splitAt);
        entry.hasMoreRemote = hasMore !== false;
        reset = true;
      } else {
        const boundaryMsg = entry.rendered[0] ?? cleanIncoming[0];
        let combined = normalizeAndSort([...existingAll, ...cleanIncoming]);
        if (combined.length > MAX_RAM_MESSAGES_PER_CHAT) {
          combined = combined.slice(-MAX_RAM_MESSAGES_PER_CHAT);
          entry.hasMoreRemote = true;
        }
        if (hadRendered && boundaryMsg) {
          const splitIdx = combined.findIndex((m) => compareMessages(m, boundaryMsg) >= 0);
          if (splitIdx >= 0) {
            entry.readyOlder = combined.slice(0, splitIdx);
            entry.rendered = combined.slice(splitIdx);
          } else {
            const fallbackSplit = Math.max(0, combined.length - initialWindowSize);
            entry.readyOlder = combined.slice(0, fallbackSplit);
            entry.rendered = combined.slice(fallbackSplit);
          }
        } else {
          const splitAt = Math.max(0, combined.length - initialWindowSize);
          entry.readyOlder = combined.slice(0, splitAt);
          entry.rendered = combined.slice(splitAt);
        }
        if (entry.readyOlder.length === 0 && hasMore === false) {
          entry.hasMoreRemote = false;
        }
      }
    }

    this.#schedulePersist(chatId);
    return { rendered: entry.rendered, reset };
  }

  /**
   * Append newly fetched older messages into `readyOlder` (not yet mounted in DOM).
   */
  applyOlderPage(chatId, incoming, { hasMore, cursorId } = {}) {
    const entry = this.#getOrCreate(chatId);
    const list = Array.isArray(incoming) ? incoming : [];

    const existingIds = new Set();
    for (const m of entry.readyOlder) existingIds.add(String(m.id));
    for (const m of entry.rendered) existingIds.add(String(m.id));

    const oldestRendered = entry.rendered[0];
    const oldestReady = entry.readyOlder[0];
    const ceiling = oldestReady ?? oldestRendered ?? null;

    const strictlyOlder = [];
    for (const msg of list) {
      if (!msg || msg.id === undefined || msg.id === null) continue;
      const id = String(msg.id);
      if (id === cursorId || existingIds.has(id)) continue;
      if (ceiling && compareMessages(msg, ceiling) > 0) continue;
      existingIds.add(id);
      strictlyOlder.push(msg);
    }

    if (strictlyOlder.length > 0) {
      let mergedReady = normalizeAndSort([...strictlyOlder, ...entry.readyOlder]);
      const maxReady = Math.max(0, MAX_RAM_MESSAGES_PER_CHAT - entry.rendered.length);
      if (mergedReady.length > maxReady) {
        mergedReady = mergedReady.slice(-maxReady);
      }
      entry.readyOlder = mergedReady;
    }

    if (strictlyOlder.length === 0 || hasMore === false) {
      entry.hasMoreRemote = false;
    }

    if (strictlyOlder.length > 0 || hasMore === false) {
      this.#schedulePersist(chatId);
    }
    return strictlyOlder.length;
  }

  /**
   * Move up to `batchSize` newest messages from `readyOlder` to the front of `rendered`.
   * Returns the exact ascending slice prepended so the DOM can do O(K) insertion.
   */
  drainOlderBatch(chatId, batchSize = PREPEND_BATCH_SIZE) {
    const entry = this.#chats.get(chatId);
    if (!entry || entry.readyOlder.length === 0) return [];
    const count = Math.min(batchSize, entry.readyOlder.length);
    const splitAt = entry.readyOlder.length - count;
    const batch = entry.readyOlder.slice(splitAt);
    entry.readyOlder = entry.readyOlder.slice(0, splitAt);
    entry.rendered = [...batch, ...entry.rendered];
    entry.lastTouchedAt = Date.now();
    return batch;
  }

  /**
   * If `messageId` is already buffered in `readyOlder` (or `rendered`), reveal it into
   * `rendered` together with up to `contextBefore` older neighbors while keeping the
   * entire rendered list 100% contiguous down to the latest message.
   */
  revealCachedMessage(chatId, messageId, { contextBefore = 12 } = {}) {
    const entry = this.#chats.get(chatId);
    if (!entry || messageId === undefined || messageId === null) {
      return { found: false, prepended: [] };
    }
    const targetId = String(messageId);
    if (entry.rendered.some((m) => String(m.id) === targetId)) {
      entry.lastTouchedAt = Date.now();
      return { found: 'rendered', prepended: [] };
    }
    const idx = entry.readyOlder.findIndex((m) => String(m.id) === targetId);
    if (idx < 0) {
      return { found: false, prepended: [] };
    }
    const splitAt = Math.max(0, idx - Math.max(0, contextBefore));
    const batch = entry.readyOlder.slice(splitAt);
    entry.readyOlder = entry.readyOlder.slice(0, splitAt);
    entry.rendered = [...batch, ...entry.rendered];
    entry.lastTouchedAt = Date.now();
    return { found: 'readyOlder', prepended: batch };
  }

  /**
   * Apply a targeted `?around=` context window around `targetMessageId` (quote jump / search hit).
   * - If `incoming` overlaps with the cached window, merges contiguously and ensures `targetMessageId`
   *   (plus `contextBefore` preceding messages) sits inside `rendered` rather than `readyOlder`.
   * - If `incoming` is a deep historical jump disjoint from the cached tail, switches cleanly to
   *   the context window without fabricating a silent gap between old and new messages.
   */
  applyContextWindow(chatId, incoming, targetMessageId, { contextBefore = 12, hasMoreOlder = true } = {}) {
    const entry = this.#getOrCreate(chatId);
    const cleanIncoming = normalizeAndSort(Array.isArray(incoming) ? incoming : []);
    const targetId = String(targetMessageId ?? '');
    if (!targetId || !cleanIncoming.some((m) => String(m.id) === targetId)) {
      return { applied: false, disjoint: false, rendered: entry.rendered };
    }

    const existingAll = [...entry.readyOlder, ...entry.rendered];
    const existingIds = new Set(existingAll.map((m) => String(m.id)));
    const hasOverlap = existingAll.length > 0 && cleanIncoming.some((m) => existingIds.has(String(m.id)));

    if (hasOverlap || existingAll.length === 0) {
      let combined = normalizeAndSort([...existingAll, ...cleanIncoming]);
      if (combined.length > MAX_RAM_MESSAGES_PER_CHAT) {
        const tIdxFull = combined.findIndex((m) => String(m.id) === targetId);
        const start = Math.max(0, Math.min(combined.length - MAX_RAM_MESSAGES_PER_CHAT, tIdxFull - Math.max(0, contextBefore)));
        combined = combined.slice(start, start + MAX_RAM_MESSAGES_PER_CHAT);
        if (start > 0) entry.hasMoreRemote = true;
      }
      const targetIdx = combined.findIndex((m) => String(m.id) === targetId);
      const prevBoundary = entry.rendered[0];
      const prevSplitIdx = prevBoundary
        ? combined.findIndex((m) => compareMessages(m, prevBoundary) >= 0)
        : Math.max(0, combined.length - INITIAL_RENDER_COUNT);
      const desiredTargetSplit = Math.max(0, targetIdx - Math.max(0, contextBefore));
      const splitIdx = prevSplitIdx >= 0 ? Math.min(prevSplitIdx, desiredTargetSplit) : desiredTargetSplit;
      entry.readyOlder = combined.slice(0, splitIdx);
      entry.rendered = combined.slice(splitIdx);
      if (typeof hasMoreOlder === 'boolean' && hasMoreOlder) {
        entry.hasMoreRemote = true;
      }
      this.#schedulePersist(chatId);
      return { applied: true, disjoint: false, rendered: entry.rendered };
    }

    // Disjoint deep-history window: render the context window directly without a silent sequence gap.
    entry.readyOlder = [];
    entry.rendered = cleanIncoming;
    entry.hasMoreRemote = hasMoreOlder !== false;
    return { applied: true, disjoint: true, rendered: entry.rendered };
  }

  /**
   * When jumping back to the bottom of a deep chat, move older rendered messages back
   * into `readyOlder` so the live DOM stays lean while scroll-up stays 0ms warm.
   */
  trimRenderedToTail(chatId, keepCount = TRIM_TAIL_KEEP_COUNT) {
    const entry = this.#chats.get(chatId);
    if (!entry || entry.rendered.length <= keepCount) return false;
    const splitAt = entry.rendered.length - keepCount;
    const moved = entry.rendered.slice(0, splitAt);
    entry.rendered = entry.rendered.slice(splitAt);
    let nextReady = [...entry.readyOlder, ...moved];
    const maxReady = Math.max(0, MAX_RAM_MESSAGES_PER_CHAT - entry.rendered.length);
    if (nextReady.length > maxReady) {
      nextReady = nextReady.slice(-maxReady);
      entry.hasMoreRemote = true;
    }
    entry.readyOlder = nextReady;
    return true;
  }

  /**
   * Proactively warm `readyOlder` up to `targetBuffer` messages ahead of the rendered top.
   * Serialized per chat (at most 1 in-flight network request).
   */
  async ensurePrefetched(
    chatId,
    fetchPage,
    { targetBuffer = PREFETCH_TARGET_BUFFER, pageSize = PREFETCH_PAGE_SIZE, maxHops = 2 } = {},
  ) {
    const entry = this.#getOrCreate(chatId);
    if (!entry.hasMoreRemote || entry.readyOlder.length >= targetBuffer) {
      return 0;
    }
    if (entry.fetchingOlder) {
      return await entry.fetchingOlder;
    }

    const epoch = this.#wipeEpoch;
    const task = (async () => {
      let totalAdded = 0;
      let hops = 0;
      while (
        epoch === this.#wipeEpoch &&
        entry.hasMoreRemote &&
        entry.readyOlder.length < targetBuffer &&
        hops < maxHops
      ) {
        const cursor = this.getOldestKnownId(chatId);
        if (!cursor) {
          entry.hasMoreRemote = false;
          break;
        }
        hops++;
        let result;
        try {
          result = await fetchPage(chatId, cursor, pageSize);
        } catch {
          break;
        }
        if (epoch !== this.#wipeEpoch || !result) break;
        const added = this.applyOlderPage(chatId, result.messages, {
          hasMore: result.hasMore,
          cursorId: cursor,
        });
        totalAdded += added;
        if (added === 0) break;
      }
      return totalAdded;
    })();

    entry.fetchingOlder = task;
    try {
      return await task;
    } finally {
      if (entry.fetchingOlder === task) {
        entry.fetchingOlder = null;
      }
    }
  }

  #schedulePersist(chatId) {
    if (!this.#enableIdb) return;
    const prev = this.#persistTimers.get(chatId);
    if (prev !== undefined) {
      clearTimeout(prev);
    }
    const timer = setTimeout(() => {
      this.#persistTimers.delete(chatId);
      void this.#persistChat(chatId);
    }, IDB_WRITE_DEBOUNCE_MS);
    this.#persistTimers.set(chatId, timer);
  }

  async #persistChat(chatId) {
    const entry = this.#chats.get(chatId);
    if (!entry || !this.#enableIdb) return;
    const epoch = this.#wipeEpoch;
    const db = await this.#openDb();
    if (!db || epoch !== this.#wipeEpoch) return;

    const all = [...entry.readyOlder, ...entry.rendered];
    const trimmed = all.length > MAX_IDB_MESSAGES_PER_CHAT ? all.slice(-MAX_IDB_MESSAGES_PER_CHAT) : all;
    const hasMoreForStored = all.length > MAX_IDB_MESSAGES_PER_CHAT ? true : entry.hasMoreRemote;

    try {
      await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        store.put({
          chatId,
          updatedAt: Date.now(),
          hasMoreRemote: hasMoreForStored,
          messages: trimmed,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
      await this.#pruneIdbLru(db, epoch);
    } catch {
      // Best-effort persistence (quota exceeded / private mode)
    }
  }

  async #pruneIdbLru(db, epoch) {
    if (epoch !== this.#wipeEpoch) return;
    try {
      await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        const countReq = store.count();
        countReq.onsuccess = () => {
          const excess = (countReq.result || 0) - MAX_IDB_CHATS;
          if (excess <= 0) {
            resolve();
            return;
          }
          const index = store.index('updatedAt');
          let deleted = 0;
          const cursorReq = index.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor || deleted >= excess) return;
            cursor.delete();
            deleted++;
            cursor.continue();
          };
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      // ignore
    }
  }

  removeMessage(chatId, messageId) {
    const entry = this.#chats.get(chatId);
    if (!entry) return false;
    const idStr = String(messageId);
    const prevLen = entry.rendered.length + entry.readyOlder.length;
    entry.rendered = entry.rendered.filter((m) => String(m.id) !== idStr);
    entry.readyOlder = entry.readyOlder.filter((m) => String(m.id) !== idStr);
    const changed = entry.rendered.length + entry.readyOlder.length !== prevLen;
    if (changed) {
      this.#schedulePersist(chatId);
    }
    return changed;
  }

  /**
   * Update existing cached messages in-place (e.g., remote reaction/edit/delete on a
   * scrolled-up older message) without changing rendered window bounds or scroll position.
   */
  patchMessages(chatId, incoming) {
    const entry = this.#chats.get(chatId);
    if (!entry || !Array.isArray(incoming) || incoming.length === 0) return false;
    const byId = new Map();
    for (const msg of incoming) {
      if (!msg || msg.id === undefined || msg.id === null) continue;
      byId.set(String(msg.id), msg);
    }
    if (byId.size === 0) return false;
    let changed = false;
    entry.rendered = entry.rendered.map((m) => {
      const fresh = byId.get(String(m.id));
      if (!fresh) return m;
      changed = true;
      return fresh;
    });
    entry.readyOlder = entry.readyOlder.map((m) => {
      const fresh = byId.get(String(m.id));
      if (!fresh) return m;
      changed = true;
      return fresh;
    });
    if (changed) {
      entry.lastTouchedAt = Date.now();
      this.#schedulePersist(chatId);
    }
    return changed;
  }

  /**
   * Drop pre-fetched older pages for a chat so future upward scrolls refetch fresh
   * server state after an out-of-band remote mutation (reaction, edit, delete, poll).
   */
  invalidateOlderCache(chatId) {
    const entry = this.#chats.get(chatId);
    if (!entry || entry.readyOlder.length === 0) return false;
    entry.readyOlder = [];
    entry.hasMoreRemote = true;
    this.#schedulePersist(chatId);
    return true;
  }

  clearChat(chatId) {
    const entry = this.#chats.get(chatId);
    if (entry) {
      entry.rendered = [];
      entry.readyOlder = [];
      entry.hasMoreRemote = false;
      this.#schedulePersist(chatId);
    }
  }

  wipe() {
    this.#wipeEpoch++;
    for (const timer of this.#persistTimers.values()) {
      clearTimeout(timer);
    }
    this.#persistTimers.clear();
    this.#chats.clear();
    if (this.#dbInstance) {
      try {
        this.#dbInstance.close();
      } catch {
        // ignore
      }
      this.#dbInstance = null;
    }
    this.#dbPromise = null;
    if (this.#enableIdb) {
      try {
        indexedDB.deleteDatabase(IDB_NAME);
      } catch {
        // ignore
      }
    }
  }
}
