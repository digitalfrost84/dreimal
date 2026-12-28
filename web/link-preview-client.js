// Client-side link preview cache & coalesced fetcher for Dreimal WebGUI.
//
// Interface guarantees:
// - Synchronous in-memory LRU cache keyed by normalized URL (hash stripped),
//   using a monotonic clock (performance.now()) so wall-clock jumps cannot
//   serve stale entries.
// - Strictly positive caching: errors, aborts, timeouts, and empty/invalid
//   payloads are never cached.
// - Strict writer fencing: fetch start timestamp is recorded before network
//   I/O; slower stale responses cannot overwrite fresher entries.
// - Decoupled in-flight coalescing: one network request per URL, surviving
//   chat switches and fast sends so background fetches finish warming the cache.
// - Bounded pre-send grace wait (waitForInFlight): awaits an already in-flight
//   fetch for at most maxWaitMs without aborting it on timeout.
// - Privacy-first lifecycle: memory-only (never written to Web Storage),
//   cleared and epoch-fenced on logout via clear().

export const DEFAULT_LINK_PREVIEW_CACHE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_LINK_PREVIEW_MAX_CACHE_ENTRIES = 64;
export const DEFAULT_LINK_PREVIEW_FETCH_TIMEOUT_MS = 5_000;
export const DEFAULT_LINK_PREVIEW_MAX_CONCURRENT = 4;
export const DEFAULT_LINK_PREVIEW_SEND_GRACE_MS = 350;

const MAX_PREVIEW_URL_LENGTH = 2048;

/**
 * Normalize an http(s) URL into a canonical cache key (strips fragment,
 * rejects non-http(s) schemes and embedded credentials). Matches the server's
 * validatePreviewTargetUrl key normalization.
 */
export function normalizeLinkPreviewUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PREVIEW_URL_LENGTH) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password || !parsed.hostname) {
    return null;
  }
  parsed.hash = '';
  return parsed.href;
}

/**
 * Validate that a preview payload carries non-empty formatted text and title
 * before committing it to cache or applying it to a message.
 */
export function isValidLinkPreviewPayload(preview) {
  return Boolean(
    preview &&
      typeof preview === 'object' &&
      typeof preview.formattedText === 'string' &&
      preview.formattedText.trim().length > 0 &&
      typeof preview.title === 'string' &&
      preview.title.trim().length > 0,
  );
}

export class LinkPreviewClient {
  /**
   * @param {{
   *   fetchPreview: (url: string, opts: { signal: AbortSignal }) => Promise<object | null>,
   *   now?: () => number,
   *   ttlMs?: number,
   *   maxEntries?: number,
   *   fetchTimeoutMs?: number,
   *   maxConcurrent?: number,
   * }} options
   */
  constructor(options) {
    if (!options || typeof options.fetchPreview !== 'function') {
      throw new TypeError('LinkPreviewClient requires a fetchPreview function');
    }
    this._fetchPreview = options.fetchPreview;
    this._now = typeof options.now === 'function' ? options.now : () => performance.now();
    this._ttlMs =
      typeof options.ttlMs === 'number' && options.ttlMs > 0
        ? options.ttlMs
        : DEFAULT_LINK_PREVIEW_CACHE_TTL_MS;
    this._maxEntries =
      typeof options.maxEntries === 'number' && options.maxEntries >= 1
        ? Math.floor(options.maxEntries)
        : DEFAULT_LINK_PREVIEW_MAX_CACHE_ENTRIES;
    this._fetchTimeoutMs =
      typeof options.fetchTimeoutMs === 'number' && options.fetchTimeoutMs > 0
        ? options.fetchTimeoutMs
        : DEFAULT_LINK_PREVIEW_FETCH_TIMEOUT_MS;
    this._maxConcurrent =
      typeof options.maxConcurrent === 'number' && options.maxConcurrent >= 1
        ? Math.floor(options.maxConcurrent)
        : DEFAULT_LINK_PREVIEW_MAX_CONCURRENT;

    // Insertion-ordered Map used as O(1) LRU: oldest key is first.
    this._cache = new Map();
    // Active coalesced fetches: key -> { promise, controller, startedAtMs }
    this._inFlight = new Map();
    // Bumped on clear() so pre-logout fetches can never repopulate the cache.
    this._epoch = 0;
  }

  get size() {
    return this._cache.size;
  }

  get inFlightCount() {
    return this._inFlight.size;
  }

  /**
   * Synchronous cache lookup. Returns the cached preview if present and fresh
   * (updating LRU recency), or null on miss/expiry.
   */
  getCached(rawUrl) {
    const key = normalizeLinkPreviewUrl(rawUrl);
    if (!key) return null;
    const entry = this._cache.get(key);
    if (!entry) return null;
    const now = this._now();
    if (entry.expiresAtMs <= now) {
      this._cache.delete(key);
      return null;
    }
    // Refresh LRU recency
    this._cache.delete(key);
    this._cache.set(key, entry);
    return entry.preview;
  }

  /**
   * Synchronous check for an active coalesced fetch for this URL.
   */
  isInFlight(rawUrl) {
    const key = normalizeLinkPreviewUrl(rawUrl);
    return Boolean(key && this._inFlight.has(key));
  }

  /**
   * Resolve a link preview via cache hit, in-flight coalescing, or a bounded
   * network fetch. Never rejects; returns null on error, timeout, or miss.
   */
  resolve(rawUrl) {
    const key = normalizeLinkPreviewUrl(rawUrl);
    if (!key) return Promise.resolve(null);

    const cached = this.getCached(key);
    if (cached) {
      return Promise.resolve(cached);
    }

    const existing = this._inFlight.get(key);
    if (existing) {
      return existing.promise;
    }

    if (this._inFlight.size >= this._maxConcurrent) {
      return Promise.resolve(null);
    }

    const epoch = this._epoch;
    const startedAtMs = this._now();
    const controller = new AbortController();
    let timeoutId = null;

    const promise = (async () => {
      timeoutId = setTimeout(() => {
        controller.abort();
      }, this._fetchTimeoutMs);
      try {
        const result = await this._fetchPreview(key, { signal: controller.signal });
        if (epoch !== this._epoch) return null;
        if (!isValidLinkPreviewPayload(result)) return null;
        this._storeCache(key, result, startedAtMs);
        return result;
      } catch {
        return null;
      } finally {
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        const current = this._inFlight.get(key);
        if (current && current.controller === controller) {
          this._inFlight.delete(key);
        }
      }
    })();

    this._inFlight.set(key, { promise, controller, startedAtMs });
    return promise;
  }

  /**
   * Wait up to maxWaitMs for an already in-flight fetch to resolve, or return
   * an immediately cached hit. Never starts a new fetch and never aborts the
   * background fetch if the grace deadline elapses.
   */
  waitForInFlight(rawUrl, maxWaitMs = DEFAULT_LINK_PREVIEW_SEND_GRACE_MS) {
    const key = normalizeLinkPreviewUrl(rawUrl);
    if (!key) return Promise.resolve(null);

    const cached = this.getCached(key);
    if (cached) {
      return Promise.resolve(cached);
    }

    const active = this._inFlight.get(key);
    if (!active) {
      return Promise.resolve(null);
    }

    const boundedMs =
      typeof maxWaitMs === 'number' && Number.isFinite(maxWaitMs) && maxWaitMs > 0
        ? Math.floor(maxWaitMs)
        : 0;
    if (boundedMs === 0) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => done(null), boundedMs);
      active.promise.then(
        (preview) => done(isValidLinkPreviewPayload(preview) ? preview : null),
        () => done(null),
      );
    });
  }

  /**
   * Drop all cached previews and abort all in-flight fetches (e.g. on logout).
   */
  clear() {
    this._epoch++;
    for (const entry of this._inFlight.values()) {
      try {
        entry.controller.abort();
      } catch {
        // ignore abort errors
      }
    }
    this._inFlight.clear();
    this._cache.clear();
  }

  _storeCache(key, preview, fetchedAtMs) {
    const prev = this._cache.get(key);
    // Strict writer fencing: reject stale older fetches.
    if (prev && prev.fetchedAtMs > fetchedAtMs) {
      return;
    }
    if (this._cache.has(key)) {
      this._cache.delete(key);
    } else if (this._cache.size >= this._maxEntries) {
      const oldestKey = this._cache.keys().next().value;
      if (oldestKey !== undefined) {
        this._cache.delete(oldestKey);
      }
    }
    this._cache.set(key, {
      fetchedAtMs,
      expiresAtMs: this._now() + this._ttlMs,
      preview,
    });
  }
}
