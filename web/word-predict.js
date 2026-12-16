/**
 * Inline word-completion controller and state machine for Threema WebGUI.
 *
 * State-machine invariants:
 * - Bounded concurrency: at most 1 in-flight + 1 latest-queued worker query.
 * - Generation + draftRevision fencing: stale worker replies never surface.
 * - Zero-flicker projection while typing through an already-shown ghost word.
 * - End-of-line guard in native <textarea>: never overlaps trailing text on the same line.
 * - Trusted Types compliant Worker creation via `threema-predict` policy.
 * - Learns strictly from the user's own `direction === 'outbound'` Threema messages
 *   (full paginated one-time backfill + incremental lastActivityAt/newestMsgId watermark).
 */
import { extractWordCompletionQuery, ProseMaskCache } from './word-predict-prose.js?v=3';

const CACHE_LIMIT = 256;
const COMPLETE_TIMEOUT_MS = 2_000;
const SYNC_PAGE_LIMIT = 200;
const SYNC_MAX_PAGES_PER_CHAT = 50;
const SYNC_CONCURRENCY = 2;

const WORKER_URL = '/word-predict-worker.js?v=3';
const WASM_URL = '/word-predict/word-predict.wasm?v=3';
const PRIOR_URL = '/word-predict/web-prior-en-de.piwp?v=1';
const METRICS_STORAGE_KEY = 'threema.wordPredictMetrics';
const LLM_DEBOUNCE_SPACE_MS = { conservative: 120, balanced: 40, active: 25 };
const LLM_DEBOUNCE_WORD_MS = { conservative: 160, balanced: 75, active: 50 };
const FAST_API_DEBOUNCE_SPACE_MS = { conservative: 240, balanced: 130, active: 70 };
const FAST_API_DEBOUNCE_WORD_MS = { conservative: 300, balanced: 190, active: 110 };
const LLM_CACHE_LIMIT = 96;
const PREFETCH_COOLDOWN_MS = 30_000;

export const WORD_PREDICT_SENSITIVITY_THRESHOLDS = Object.freeze({
  conservative: 0.22,
  balanced: 0.12,
  active: 0.06,
});

export function normalizeSensitivity(level) {
  if (level === 'conservative' || level === 'balanced' || level === 'active') {
    return level;
  }
  return 'balanced';
}

export function normalizeReplyBackend() {
  return 'local';
}

export function sensitivityToThreshold(level) {
  return WORD_PREDICT_SENSITIVITY_THRESHOLDS[normalizeSensitivity(level)];
}

export function parseConversationActivityMs(conv) {
  if (!conv || typeof conv !== 'object') return 0;
  if (typeof conv.lastActivityAt === 'string' && conv.lastActivityAt) {
    const parsed = Date.parse(conv.lastActivityAt);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (typeof conv.lastMessageTimestamp === 'number' && Number.isFinite(conv.lastMessageTimestamp) && conv.lastMessageTimestamp > 0) {
    return conv.lastMessageTimestamp;
  }
  return 0;
}

const predictWorkerPolicy =
  typeof window !== 'undefined'
    ? window.trustedTypes?.createPolicy('threema-predict', {
        createScriptURL(url) {
          if (url === '/word-predict-worker.js' || /^\/word-predict-worker\.js\?v=[a-zA-Z0-9._-]+$/.test(url)) {
            return url;
          }
          throw new TypeError(`Refused untrusted word-predict worker URL: ${url}`);
        },
      })
    : null;

export function isAtEndOfLine(text, caret) {
  return caret >= text.length || text[caret] === '\n';
}

export function shouldAppendTrailingSpace(text, caret, suffix = '') {
  if (suffix && /[\s.,;:!?…)\]}"']$/u.test(suffix)) return false;
  if (caret >= text.length) return true;
  const next = text[caret] ?? '';
  return !/[\s.,;:!?)\]}"']/u.test(next);
}

/** Extract the first word (including any leading spaces and one trailing space) from a multi-word ghost suffix. */
export function takeNextWordChunk(suffix) {
  if (typeof suffix !== 'string' || !suffix) return '';
  const m = /^\s*\S+\s?/u.exec(suffix);
  return m ? m[0] : suffix;
}

/**
 * Extract only the authenticated user's own outbound prose messages from Threema chat history.
 * When `afterMessageId` is supplied and present in `messages` (oldest -> newest),
 * returns only messages strictly newer than `afterMessageId` to avoid double-counting.
 */
export function extractOutboundThreemaTexts(messages, { afterMessageId = '' } = {}) {
  const out = [];
  if (!Array.isArray(messages) || messages.length === 0) return out;
  let startIdx = 0;
  if (afterMessageId) {
    const idx = messages.findIndex((m) => m && String(m.id ?? m.messageId ?? '') === afterMessageId);
    if (idx >= 0) {
      startIdx = idx + 1;
    }
  }
  for (let i = startIdx; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || msg.direction !== 'outbound' || msg.kind === 'status' || msg.kind === 'deleted') continue;
    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    if (text.length >= 4 && text.length <= 4_000 && !text.startsWith('/')) {
      out.push(text);
    }
  }
  return out;
}

function readLocalMetrics() {
  const empty = { shown: 0, accepted: 0, dismissed: 0, savedChars: 0 };
  if (typeof localStorage === 'undefined') return empty;
  try {
    const raw = localStorage.getItem(METRICS_STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    const clean = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    return {
      shown: clean(parsed?.shown),
      accepted: clean(parsed?.accepted),
      dismissed: clean(parsed?.dismissed),
      savedChars: clean(parsed?.savedChars),
    };
  } catch {
    return empty;
  }
}

function writeLocalMetrics(metrics) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(
      METRICS_STORAGE_KEY,
      JSON.stringify({
        shown: metrics.shown,
        accepted: metrics.accepted,
        dismissed: metrics.dismissed,
        savedChars: metrics.savedChars,
      }),
    );
  } catch {
    // Private browsing or quota full
  }
}

const NGRAM_BLEND_WEIGHT = 0.3;
const BLEND_SHOW_THRESHOLD = 0.05;

/**
 * Blend local n-gram and tiny base-model single-word predictions (70/30 base/n-gram).
 * When both engines agree on the same suffix, their weighted confidences sum; otherwise
 * the higher weighted pick must clear the display threshold or we stay silent.
 */
export function blendPredictions(ngram, baseModel, { threshold = BLEND_SHOW_THRESHOLD } = {}) {
  const n = ngram && typeof ngram.suffix === 'string' && ngram.suffix.length > 0 ? ngram : null;
  const b = baseModel && typeof baseModel.suffix === 'string' && baseModel.suffix.length > 0 ? baseModel : null;
  if (!n && !b) return null;
  const nConf = n && typeof n.confidence === 'number' && Number.isFinite(n.confidence) ? Math.max(0, Math.min(1, n.confidence)) : 0;
  const bConf = b && typeof b.confidence === 'number' && Number.isFinite(b.confidence) ? Math.max(0, Math.min(1, b.confidence)) : 0;
  const agree = Boolean(n && b && n.suffix.toLocaleLowerCase() === b.suffix.toLocaleLowerCase());
  const shared = agree ? NGRAM_BLEND_WEIGHT * nConf + (1 - NGRAM_BLEND_WEIGHT) * bConf : 0;
  const ngramScore = agree ? shared : n ? NGRAM_BLEND_WEIGHT * nConf : 0;
  const baseScore = agree ? shared : b ? (1 - NGRAM_BLEND_WEIGHT) * bConf : 0;
  // On case-insensitive agreement, prefer the contextual base model's casing (e.g. German noun "Dank" over lowercase "dank").
  const pick = agree ? b : baseScore > ngramScore ? b : n;
  const confidence = Math.max(ngramScore, baseScore);
  const minThreshold = typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0 ? threshold : BLEND_SHOW_THRESHOLD;
  return pick && confidence >= minThreshold ? { suffix: pick.suffix, confidence } : null;
}

export class WordCompletionEngine {
  #backend;
  #onChange;
  #prose = new ProseMaskCache();
  #cache = new Map();
  #generation = 0;
  #draftRevision = 0;
  #active = null;
  #queued = null;
  #lastShown = null;
  #displayed = null;
  #dismissedWordSlot = null;
  #currentQuery = null;

  constructor(backend, onChange) {
    this.#backend = backend;
    this.#onChange = onChange;
  }

  invalidateCache() {
    this.#cache.clear();
    this.#lastShown = null;
  }

  resetScope() {
    this.#generation += 1;
    this.#draftRevision = 0;
    this.#queued = null;
    this.#lastShown = null;
    this.#displayed = null;
    this.#dismissedWordSlot = null;
    this.#currentQuery = null;
  }

  dismiss() {
    this.#queued = null;
    this.#lastShown = null;
    if (this.#currentQuery) {
      this.#dismissedWordSlot = `${this.#currentQuery.before}\u0000${this.#currentQuery.wordStart}`;
    }
    this.#displayed = null;
  }

  clearDisplayed() {
    this.#queued = null;
    this.#currentQuery = null;
    this.#displayed = null;
  }

  observeSubmitted(text) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed || trimmed.startsWith('/')) return;
    this.#cache.clear();
    this.resetScope();
    if (!this.#backend.failed) {
      this.#backend.observe([trimmed]);
    }
  }

  resolve(text, caret, draftRevision, eligible) {
    this.#draftRevision = draftRevision;
    if (!eligible || this.#backend.failed) {
      this.#queued = null;
      this.#currentQuery = null;
      this.#displayed = null;
      return null;
    }
    if (!isAtEndOfLine(text, caret)) {
      this.#queued = null;
      this.#currentQuery = null;
      this.#lastShown = null;
      this.#displayed = null;
      return null;
    }
    const base = extractWordCompletionQuery(text, caret, this.#prose);
    if (!base) {
      this.#queued = null;
      this.#currentQuery = null;
      this.#lastShown = null;
      this.#displayed = null;
      return null;
    }
    const wordSlot = `${base.before}\u0000${base.wordStart}`;
    if (this.#dismissedWordSlot === wordSlot) {
      this.#queued = null;
      this.#currentQuery = null;
      this.#displayed = null;
      return null;
    }
    if (this.#dismissedWordSlot !== null) {
      this.#dismissedWordSlot = null;
    }

    const query = {
      ...base,
      key: `${base.prefix}\u0000${base.before}`,
      generation: this.#generation,
      draftRevision,
    };
    this.#currentQuery = query;

    if (!this.#cache.has(query.key)) {
      this.#schedule(query);
    }
    const cached = this.#cache.get(query.key);
    const hit = cached !== undefined ? cached : this.#project(query);
    const suffix = hit?.suffix ?? null;
    this.#displayed = {
      key: query.key,
      suffix,
      generation: this.#generation,
      draftRevision,
    };
    if (suffix) {
      this.#lastShown = { before: query.before, word: query.prefix + suffix, confidence: hit.confidence ?? 0.5 };
      return { suffix, confidence: hit.confidence ?? 0.5, query: base };
    }
    return null;
  }

  getCurrentQuery() {
    return this.#currentQuery;
  }

  #project(query) {
    const shown = this.#lastShown;
    if (!shown || shown.before !== query.before || shown.word.length <= query.prefix.length) {
      return null;
    }
    if (!shown.word.toLocaleLowerCase().startsWith(query.prefix.toLocaleLowerCase())) {
      return null;
    }
    const remainder = shown.word.slice(query.prefix.length);
    return remainder.length > 0 ? { suffix: remainder, confidence: shown.confidence ?? 0.5 } : null;
  }

  #schedule(query) {
    if (this.#active?.key === query.key || this.#queued?.key === query.key) return;
    if (this.#active !== null) {
      this.#queued = query;
      return;
    }
    void this.#run(query);
  }

  async #run(query) {
    this.#active = query;
    let entry;
    try {
      const answer = await this.#backend.complete(query.before, query.prefix);
      entry =
        answer?.suffix
          ? {
              suffix: answer.suffix,
              confidence:
                typeof answer.confidence === 'number' && Number.isFinite(answer.confidence)
                  ? answer.confidence
                  : 0.5,
            }
          : null;
    } catch {
      entry = null;
    }
    if (this.#active === query) {
      this.#active = null;
    }

    const sameGen = query.generation === this.#generation;
    if (sameGen && !this.#backend.failed) {
      if (this.#cache.size >= CACHE_LIMIT) this.#cache.clear();
      this.#cache.set(query.key, entry);
    }

    const nextQueued = this.#queued;
    this.#queued = null;
    if (
      nextQueued &&
      !this.#backend.failed &&
      nextQueued.generation === this.#generation &&
      !this.#cache.has(nextQueued.key)
    ) {
      void this.#run(nextQueued);
    }

    const current = this.#currentQuery;
    const displayed = this.#displayed;
    if (
      sameGen &&
      !this.#backend.failed &&
      current &&
      current.generation === query.generation &&
      current.draftRevision === query.draftRevision &&
      current.key === query.key
    ) {
      const effectiveHit = entry ?? this.#project(query);
      const effective = effectiveHit?.suffix ?? null;
      if (displayed?.suffix !== effective) {
        this.#displayed = {
          key: query.key,
          suffix: effective,
          generation: this.#generation,
          draftRevision: query.draftRevision,
        };
        if (effective) {
          this.#lastShown = {
            before: query.before,
            word: query.prefix + effective,
            confidence: effectiveHit?.confidence ?? 0.5,
          };
        }
        this.#onChange();
      }
    }
  }
}

class ThreemaWorkerBackend {
  #worker = null;
  #ready = null;
  #isReady = false;
  #failed = false;
  #reqSeq = 1;
  #pending = new Map();
  #watermarks = Object.create(null);
  #scopeKey;
  #threshold;
  #learnedMessages = 0;
  #onStats;
  #syncing = false;

  constructor(scopeKey, { threshold = WORD_PREDICT_SENSITIVITY_THRESHOLDS.balanced, onStats } = {}) {
    this.#scopeKey = scopeKey || 'default';
    this.#threshold = threshold;
    this.#onStats = onStats;
  }

  get failed() {
    return this.#failed;
  }

  get learnedMessages() {
    return this.#learnedMessages;
  }

  setThreshold(threshold) {
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0 || threshold >= 1) return;
    this.#threshold = threshold;
    if (this.#isReady && this.#worker && !this.#failed) {
      try {
        this.#worker.postMessage({ type: 'setThreshold', threshold }, []);
      } catch {
        // ignore
      }
    }
  }

  #ensureStarted() {
    if (this.#failed) return Promise.resolve(false);
    if (this.#isReady) return Promise.resolve(true);
    if (this.#ready) return this.#ready;
    if (typeof Worker !== 'function' || typeof WebAssembly === 'undefined' || typeof window === 'undefined') {
      this.#failed = true;
      return Promise.resolve(false);
    }

    this.#ready = new Promise((resolve) => {
      try {
        const scriptUrl = predictWorkerPolicy ? predictWorkerPolicy.createScriptURL(WORKER_URL) : WORKER_URL;
        const worker = new Worker(scriptUrl);
        this.#worker = worker;

        const initReqId = this.#reqSeq++;
        const initTimeout = setTimeout(() => {
          this.#markFailed('worker init timeout');
          resolve(false);
        }, 15_000);

        worker.addEventListener('error', (ev) => {
          clearTimeout(initTimeout);
          this.#markFailed(ev?.message || 'worker error');
          resolve(false);
        });

        worker.addEventListener('message', (event) => {
          const data = event.data;
          if (!data || typeof data !== 'object') return;
          if (data.type === 'ready' && data.reqId === initReqId) {
            clearTimeout(initTimeout);
            this.#isReady = true;
            if (data.watermarks && typeof data.watermarks === 'object') {
              this.#watermarks = Object.assign(Object.create(null), data.watermarks);
            }
            if (typeof data.learnedMessages === 'number' && Number.isFinite(data.learnedMessages)) {
              this.#learnedMessages = Math.max(0, Math.floor(data.learnedMessages));
              this.#onStats?.({ learnedMessages: this.#learnedMessages });
            }
            resolve(true);
            return;
          }
          if (data.type === 'error' && data.reqId === initReqId) {
            clearTimeout(initTimeout);
            this.#markFailed(data.message || 'worker init error');
            resolve(false);
            return;
          }
          if ((data.type === 'stats' || data.type === 'synced') && typeof data.learnedMessages === 'number') {
            this.#learnedMessages = Math.max(0, Math.floor(data.learnedMessages));
            this.#onStats?.({ learnedMessages: this.#learnedMessages, learnedDelta: Number(data.learned ?? 0) });
            return;
          }
          if (data.type === 'completeResult' && typeof data.reqId === 'number') {
            const slot = this.#pending.get(data.reqId);
            if (slot) {
              clearTimeout(slot.timer);
              this.#pending.delete(data.reqId);
              const raw = data.result;
              slot.resolve(raw && typeof raw.suffix === 'string' && raw.suffix.length > 0 ? raw : null);
            }
          }
        });

        worker.postMessage(
          {
            type: 'init',
            reqId: initReqId,
            scopeKey: this.#scopeKey,
            threshold: this.#threshold,
            wasmUrl: new URL(WASM_URL, window.location.href).href,
            priorUrl: new URL(PRIOR_URL, window.location.href).href,
          },
          [],
        );
      } catch (err) {
        this.#markFailed(err instanceof Error ? err.message : String(err));
        resolve(false);
      }
    });

    return this.#ready;
  }

  #markFailed(reason) {
    if (reason && typeof console !== 'undefined') {
      console.warn('[word-predict] disabled:', reason);
    }
    this.#failed = true;
    this.#isReady = false;
    for (const slot of this.#pending.values()) {
      clearTimeout(slot.timer);
      slot.resolve(null);
    }
    this.#pending.clear();
    try {
      this.#worker?.terminate();
    } catch {
      // ignore
    }
    this.#worker = null;
  }

  async complete(before, prefix) {
    const ok = await this.#ensureStarted();
    if (!ok || !this.#worker || this.#failed) return null;
    const reqId = this.#reqSeq++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(reqId);
        resolve(null);
      }, COMPLETE_TIMEOUT_MS);
      this.#pending.set(reqId, { resolve, timer });
      try {
        this.#worker.postMessage({ type: 'complete', reqId, before, prefix }, []);
      } catch {
        clearTimeout(timer);
        this.#pending.delete(reqId);
        resolve(null);
      }
    });
  }

  observe(prompts) {
    if (this.#failed || !prompts.length) return;
    void this.#ensureStarted().then((ok) => {
      if (ok && this.#worker && !this.#failed) {
        this.#worker.postMessage({ type: 'observe', prompts: [...prompts] }, []);
      }
    });
  }

  async seedFromConversations(conversations, apiFetch) {
    if (this.#failed || this.#syncing || !Array.isArray(conversations) || conversations.length === 0) {
      return 0;
    }
    this.#syncing = true;
    try {
      const ok = await this.#ensureStarted();
      if (!ok || this.#failed || !this.#worker) return 0;

      // Skip empty conversations; sort most-recently-active first.
      const toSync = conversations
        .filter((c) => {
          if (!c?.chatId) return false;
          if (typeof c.totalMessageCount === 'number' && c.totalMessageCount <= 0) return false;
          const activityMs = parseConversationActivityMs(c);
          const prev = this.#watermarks[c.chatId];
          if (!prev || !prev.backfilled) return true;
          return activityMs > Number(prev.lastActivityMs ?? 0);
        })
        .sort((a, b) => parseConversationActivityMs(b) - parseConversationActivityMs(a));

      if (toSync.length === 0) return 0;

      let totalPromptsSent = 0;
      let idx = 0;
      const workerTask = async () => {
        while (idx < toSync.length && !this.#failed) {
          const conv = toSync[idx++];
          if (!conv) break;
          const prev = this.#watermarks[conv.chatId];
          const needsFullBackfill = !prev || !prev.backfilled;
          const activityMs = parseConversationActivityMs(conv) || Date.now();

          try {
            let newestMsgId = prev?.newestMsgId ?? '';
            const collectedPages = [];
            let before = undefined;
            const maxPages = needsFullBackfill ? SYNC_MAX_PAGES_PER_CHAT : 1;

            for (let page = 0; page < maxPages && !this.#failed; page += 1) {
              const qs = before
                ? `?limit=${SYNC_PAGE_LIMIT}&before=${encodeURIComponent(before)}`
                : `?limit=${SYNC_PAGE_LIMIT}`;
              const res = await apiFetch(`/v1/conversations/${encodeURIComponent(conv.chatId)}/messages${qs}`);
              if (!res.ok) break;
              const data = await res.json();
              const msgs = Array.isArray(data?.messages) ? data.messages : [];
              if (msgs.length === 0) break;

              if (page === 0) {
                const lastMsg = msgs[msgs.length - 1];
                const id = String(lastMsg?.id ?? lastMsg?.messageId ?? '');
                if (id) newestMsgId = id;
              }

              const prompts = extractOutboundThreemaTexts(msgs, {
                afterMessageId: needsFullBackfill ? '' : (prev?.newestMsgId ?? ''),
              });
              if (prompts.length > 0) {
                collectedPages.push(prompts);
              }

              if (!needsFullBackfill || !data?.hasMore) break;
              const oldest = msgs[0];
              const oldestId = String(oldest?.id ?? oldest?.messageId ?? '');
              if (!oldestId || oldestId === before) break;
              before = oldestId;
            }

            // Replay pages chronologically (oldest page first) so recency/session state is natural.
            const allPrompts = [];
            for (let p = collectedPages.length - 1; p >= 0; p -= 1) {
              for (const text of collectedPages[p]) {
                allPrompts.push(text);
              }
            }

            this.#watermarks[conv.chatId] = {
              lastActivityMs: Math.max(Number(prev?.lastActivityMs ?? 0), activityMs),
              newestMsgId,
              backfilled: true,
            };

            if (this.#worker && !this.#failed) {
              totalPromptsSent += allPrompts.length;
              this.#worker.postMessage(
                {
                  type: 'syncChat',
                  reqId: this.#reqSeq++,
                  chatId: conv.chatId,
                  lastActivityMs: this.#watermarks[conv.chatId].lastActivityMs,
                  newestMsgId,
                  backfilled: true,
                  prompts: allPrompts,
                },
                [],
              );
            }
          } catch {
            // Best-effort seeding; bilingual EN+DE prior already provides instant completions.
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(SYNC_CONCURRENCY, toSync.length) }, () => workerTask()),
      );
      return totalPromptsSent;
    } finally {
      this.#syncing = false;
    }
  }

  wipe() {
    this.#syncing = false;
    this.#isReady = false;
    this.#ready = null;
    this.#learnedMessages = 0;
    this.#watermarks = Object.create(null);
    for (const slot of this.#pending.values()) {
      clearTimeout(slot.timer);
      slot.resolve(null);
    }
    this.#pending.clear();
    if (this.#worker) {
      try {
        this.#worker.postMessage({ type: 'wipe' }, []);
      } catch {
        try {
          this.#worker.terminate();
        } catch {
          // ignore
        }
      }
      this.#worker = null;
    } else if (typeof indexedDB !== 'undefined') {
      try {
        indexedDB.deleteDatabase('threema-word-predict-v1');
      } catch {
        // ignore
      }
    }
  }
}

export function formatTouchChipLabel(beforeCaret, suffix) {
  const cleanSuffix = typeof suffix === 'string' ? suffix : '';
  if (!cleanSuffix) return '';
  if (!beforeCaret) {
    return cleanSuffix.trim();
  }
  if (/^\s/u.test(cleanSuffix) || /\s$/u.test(beforeCaret) || !/^[\p{L}\p{N}'-]/u.test(cleanSuffix)) {
    return cleanSuffix.trimStart();
  }
  const partialMatch = /([\p{L}\p{N}'-]+)$/u.exec(beforeCaret);
  if (partialMatch && partialMatch[1]) {
    return partialMatch[1] + cleanSuffix;
  }
  return cleanSuffix.trimStart();
}

export class WordPredictController {
  #backend;
  #engine;
  #input;
  #ghostEl;
  #ghostInnerEl;
  #ghostPrefixEl;
  #ghostSuffixEl;
  #ghostBadgeEl;
  #isEligible;
  #isTouchMode;
  #getChatId;
  #apiFetch;
  #onAccepted;
  #onMetricsChange;
  #onSuggestionChange;
  #ghost = null;
  #rev = 0;
  #lastDraft = '';
  #lastCaret = -1;
  #composing = false;
  #sensitivity = 'balanced';
  #replyBackend = 'local';
  #metrics = readLocalMetrics();
  #learnedMessages = 0;
  #lastCountedWordSlot = '';
  // Layer 2: isolated lanes so slow empty-composer reply fetches never block
  // fast SSE-streamed while-typing continuations from local Gemma-3-1B.
  #llmGen = 0;
  #continueDebounceTimer = null;
  #continueInFlight = null; // { chatId, draft, gen, abort }
  #continueQueued = null; // { chatId, draft, caret, rev, gen }
  #replyInFlight = null; // { chatId, gen, abort }
  #prefetchTimes = new Map(); // chatId -> timestamp ms
  #llmSuggestion = null; // { chatId, fullText, mode, gen }
  #replyChoices = null; // { chatId, choices: string[], index: number, gen: number }
  #llmCache = new Map(); // `${backend}\0${chatId}\0${draft}` -> { suffix, choices } | null
  #llmDismissedKey = null;
  #llmStatus = { available: false, model: null };
  #fastApiStatus = { available: false, model: null };
  #wordBaseStatus = { available: false, model: null };
  #wordBaseCache = new Map();
  #wordBaseTimer = null;
  #wordBasePendingKey = null;
  #wordBaseInFlight = null;
  #lastWordBase = null; // { chatId, before, word, confidence }

  constructor({
    input,
    ghostEl,
    ghostInnerEl,
    ghostPrefixEl,
    ghostSuffixEl,
    ghostBadgeEl,
    scopeKey,
    sensitivity = 'balanced',
    replyBackend = 'local',
    isEligible,
    isTouchMode,
    getChatId,
    apiFetch,
    onAccepted,
    onMetricsChange,
    onSuggestionChange,
    backend,
  }) {
    this.#input = input;
    this.#ghostEl = ghostEl;
    this.#ghostInnerEl = ghostInnerEl;
    this.#ghostPrefixEl = ghostPrefixEl;
    this.#ghostSuffixEl = ghostSuffixEl;
    this.#ghostBadgeEl = ghostBadgeEl;
    this.#isEligible = isEligible;
    this.#isTouchMode = isTouchMode;
    this.#getChatId = getChatId;
    this.#apiFetch = apiFetch;
    this.#onAccepted = onAccepted;
    this.#onMetricsChange = onMetricsChange;
    this.#onSuggestionChange = onSuggestionChange;
    this.#sensitivity = normalizeSensitivity(sensitivity);
    this.#replyBackend = normalizeReplyBackend(replyBackend);
    this.#backend =
      backend ??
      new ThreemaWorkerBackend(scopeKey, {
        threshold: sensitivityToThreshold(this.#sensitivity),
        onStats: ({ learnedMessages, learnedDelta }) => {
          this.#learnedMessages = learnedMessages;
          if (learnedDelta > 0) {
            this.#engine.invalidateCache();
          }
          this.#emitMetrics();
        },
      });
    this.#engine = new WordCompletionEngine(this.#backend, () => this.refresh());

    this.#input?.addEventListener('scroll', () => this.syncScroll(), { passive: true });
    this.#input?.addEventListener('compositionstart', () => {
      this.#composing = true;
      this.clear();
    });
    this.#input?.addEventListener('compositionend', () => {
      this.#composing = false;
      this.refresh();
    });
  }

  get activeGhost() {
    return this.#ghost;
  }

  get sensitivity() {
    return this.#sensitivity;
  }

  get replyBackend() {
    return this.#replyBackend;
  }

  get hasMultipleReplyChoices() {
    const chatId = this.#getChatId?.() ?? '';
    return Boolean(
      this.#replyChoices &&
      this.#replyChoices.chatId === chatId &&
      this.#replyChoices.gen === this.#llmGen &&
      this.#replyChoices.choices.length > 1 &&
      (this.#input?.value?.length ?? 0) === 0,
    );
  }

  cycleReplyChoice(delta) {
    if (!this.hasMultipleReplyChoices) return false;
    const rc = this.#replyChoices;
    const n = rc.choices.length;
    rc.index = ((rc.index + delta) % n + n) % n;
    this.refresh({ skipLlmSchedule: true });
    return true;
  }

  setReplyBackend(mode) {
    const next = normalizeReplyBackend(mode);
    if (next === this.#replyBackend) return;
    this.#replyBackend = next;
    this.#replyChoices = null;
    this.#llmSuggestion = null;
    this.#llmDismissedKey = null;
    this.#cancelPendingLlm();
    if ((this.#input?.value?.length ?? 0) === 0) {
      this.triggerReplyPrediction();
    } else {
      this.refresh();
    }
    this.#emitMetrics();
  }

  getMetrics() {
    const shown = this.#metrics.shown;
    const accepted = this.#metrics.accepted;
    return {
      shown,
      accepted,
      dismissed: this.#metrics.dismissed,
      savedChars: this.#metrics.savedChars,
      acceptanceRatePct: shown > 0 ? Math.round((accepted / shown) * 100) : null,
      learnedMessages: this.#learnedMessages,
      localLlm: {
        available: this.#llmStatus.available,
        model: this.#llmStatus.model,
        fastApi: { ...this.#fastApiStatus },
        wordBase: { ...this.#wordBaseStatus },
      },
    };
  }

  async refreshLocalStatus(apiFetch = this.#apiFetch) {
    if (typeof apiFetch !== 'function') return this.#llmStatus;
    try {
      const res = await apiFetch('/v1/predict/status');
      if (res.ok) {
        const data = await res.json();
        this.#llmStatus = {
          available: data?.available === true,
          model: typeof data?.model === 'string' ? data.model : null,
        };
        this.#fastApiStatus = {
          available: data?.fastApi?.available === true,
          model: typeof data?.fastApi?.model === 'string' ? data.fastApi.model : null,
        };
        this.#wordBaseStatus = {
          available: data?.wordBase?.available === true,
          model: typeof data?.wordBase?.model === 'string' ? data.wordBase.model : null,
        };
      } else {
        this.#llmStatus = { available: false, model: null };
        this.#fastApiStatus = { available: false, model: null };
        this.#wordBaseStatus = { available: false, model: null };
      }
    } catch {
      this.#llmStatus = { available: false, model: null };
      this.#fastApiStatus = { available: false, model: null };
      this.#wordBaseStatus = { available: false, model: null };
    }
    this.#emitMetrics();
    return this.#llmStatus;
  }

  #cancelPendingContinue() {
    if (this.#continueDebounceTimer !== null) {
      clearTimeout(this.#continueDebounceTimer);
      this.#continueDebounceTimer = null;
    }
    this.#continueQueued = null;
    if (this.#continueInFlight) {
      this.#continueInFlight.abort.abort();
      this.#continueInFlight = null;
    }
    if (this.#wordBaseTimer !== null) {
      clearTimeout(this.#wordBaseTimer);
      this.#wordBaseTimer = null;
    }
    this.#wordBasePendingKey = null;
    if (this.#wordBaseInFlight) {
      this.#wordBaseInFlight.abort.abort();
      this.#wordBaseInFlight = null;
    }
  }

  #projectWordBase(chatId, query) {
    const shown = this.#lastWordBase;
    if (!shown || shown.chatId !== chatId || shown.before !== query.before) return null;
    if (shown.word.length <= query.prefix.length) return null;
    if (!shown.word.toLocaleLowerCase().startsWith(query.prefix.toLocaleLowerCase())) return null;
    const remainder = shown.word.slice(query.prefix.length);
    return remainder.length > 0 ? { suffix: remainder, confidence: shown.confidence } : null;
  }

  #scheduleWordBase(chatId, query) {
    if (typeof this.#apiFetch !== 'function' || !chatId || !query || !this.#wordBaseStatus.available) return;
    const cacheKey = `${chatId}\u0000${query.before}\u0000${query.prefix}`;
    if (this.#wordBaseCache.has(cacheKey)) return;
    if (this.#wordBaseInFlight?.key === cacheKey || this.#wordBasePendingKey === cacheKey) return;

    if (this.#wordBaseTimer !== null) {
      clearTimeout(this.#wordBaseTimer);
      this.#wordBaseTimer = null;
      this.#wordBasePendingKey = null;
    }
    if (this.#wordBaseInFlight) {
      this.#wordBaseInFlight.abort.abort();
      this.#wordBaseInFlight = null;
    }
    const expectedGen = this.#llmGen;
    const delay = query.prefix.length === 0 ? 120 : 95;
    this.#wordBasePendingKey = cacheKey;
    this.#wordBaseTimer = setTimeout(() => {
      this.#wordBaseTimer = null;
      this.#wordBasePendingKey = null;
      if (expectedGen !== this.#llmGen || !this.#isEligible() || this.#composing) return;
      if (this.#getChatId?.() !== chatId) return;
      const abort = new AbortController();
      const slot = { key: cacheKey, gen: expectedGen, abort };
      this.#wordBaseInFlight = slot;
      void (async () => {
        try {
          const res = await this.#apiFetch('/v1/predict/word', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chatId, before: query.before, prefix: query.prefix }),
            signal: abort.signal,
          });
          if (!res.ok || expectedGen !== this.#llmGen || abort.signal.aborted) return;
          const data = await res.json();
          if (expectedGen !== this.#llmGen || abort.signal.aborted) return;
          const entry =
            typeof data?.suffix === 'string' && data.suffix.length > 0
              ? {
                  suffix: data.suffix,
                  confidence:
                    typeof data?.confidence === 'number' && Number.isFinite(data.confidence)
                      ? data.confidence
                      : 0.4,
                }
              : null;
          if (this.#wordBaseCache.size >= CACHE_LIMIT) this.#wordBaseCache.clear();
          this.#wordBaseCache.set(cacheKey, entry);
          if (entry) {
            this.#lastWordBase = {
              chatId,
              before: query.before,
              word: query.prefix + entry.suffix,
              confidence: entry.confidence,
            };
          }
          this.refresh({ skipLlmSchedule: true });
        } catch {
          // Aborted or local base server busy — n-gram continues unaffected.
        } finally {
          if (this.#wordBaseInFlight === slot) {
            this.#wordBaseInFlight = null;
          }
        }
      })();
    }, delay);
  }

  #cancelPendingReply() {
    if (this.#replyInFlight) {
      this.#replyInFlight.abort.abort();
      this.#replyInFlight = null;
    }
  }

  #cancelPendingLlm() {
    this.#cancelPendingContinue();
    this.#cancelPendingReply();
  }

  #projectLlm(chatId, text, caret) {
    if (!isAtEndOfLine(text, caret)) return null;
    const beforeCaret = text.slice(0, caret);

    // 1. Check pre-fetched multi-alternative reply choices (0-ms cross-alternative prefix matching).
    const rc = this.#replyChoices;
    if (rc && rc.chatId === chatId && rc.gen === this.#llmGen && rc.choices.length > 0) {
      const n = rc.choices.length;
      if (beforeCaret.length === 0) {
        const chosen = rc.choices[rc.index] ?? rc.choices[0];
        if (chosen) {
          return {
            suffix: chosen,
            mode: 'reply',
            fullText: chosen,
            choiceIndex: rc.index,
            choiceCount: n,
          };
        }
      } else {
        const lowerPrefix = beforeCaret.toLocaleLowerCase();
        for (let offset = 0; offset < n; offset += 1) {
          const idx = (rc.index + offset) % n;
          const candidate = rc.choices[idx];
          if (
            candidate &&
            candidate.length > beforeCaret.length &&
            candidate.toLocaleLowerCase().startsWith(lowerPrefix)
          ) {
            rc.index = idx;
            return {
              suffix: candidate.slice(beforeCaret.length),
              mode: 'reply',
              fullText: candidate,
              choiceIndex: idx,
              choiceCount: n,
            };
          }
        }
      }
    }

    // 2. Check while-typing continuation suggestion from local Gemma-3-1B.
    const s = this.#llmSuggestion;
    if (!s || s.chatId !== chatId || s.gen !== this.#llmGen) return null;
    if (s.mode !== 'reply' && beforeCaret.length === 0) return null;
    if (beforeCaret.length >= s.fullText.length) return null;
    if (beforeCaret.length > 0 && !s.fullText.toLocaleLowerCase().startsWith(beforeCaret.toLocaleLowerCase())) {
      return null;
    }
    const remainder = s.fullText.slice(beforeCaret.length);
    return remainder.length > 0 ? { suffix: remainder, mode: s.mode, fullText: s.fullText, choiceIndex: 0, choiceCount: 1 } : null;
  }

  #llmCacheKey(chatId, text) {
    const backendTag = text.length === 0 ? this.#replyBackend : 'local';
    return `${backendTag}\u0000${chatId}\u0000${text}`;
  }

  #applyStreamedSuggestion(chatId, reqText, suffix, mode, expectedGen, modelName, source = null) {
    if (expectedGen !== this.#llmGen) return;
    if (modelName) {
      if (source === 'fast-api') {
        if (!this.#fastApiStatus.available || this.#fastApiStatus.model !== modelName) {
          this.#fastApiStatus = { available: true, model: String(modelName) };
          this.#emitMetrics();
        }
      } else if (!this.#llmStatus.available || this.#llmStatus.model !== modelName) {
        this.#llmStatus.available = true;
        this.#llmStatus.model = String(modelName);
        this.#emitMetrics();
      }
    }
    if (!suffix) return;
    // Never overwrite richer multi-alternative reply choices on an empty composer with a local reply stream.
    if (
      reqText.length === 0 &&
      this.#replyChoices &&
      this.#replyChoices.chatId === chatId &&
      this.#replyChoices.gen === expectedGen &&
      this.#replyChoices.choices.length > 0
    ) {
      return;
    }
    const fullText = reqText + suffix;
    const curText = this.#input?.value ?? '';
    const curCaret = this.#input?.selectionStart ?? curText.length;
    const curBefore = curText.slice(0, curCaret);
    // Never apply a continuation stream after the user deleted text below reqText or emptied the composer.
    if (reqText.length > 0 && curBefore.length < reqText.length) {
      return;
    }
    if (
      (this.#input?.selectionEnd ?? curCaret) === curCaret &&
      isAtEndOfLine(curText, curCaret) &&
      curBefore.length < fullText.length &&
      (curBefore.length === 0 || fullText.toLocaleLowerCase().startsWith(curBefore.toLocaleLowerCase()))
    ) {
      const prev = this.#llmSuggestion;
      if (prev && prev.chatId === chatId && prev.gen === expectedGen && prev.fullText === fullText) {
        return;
      }
      this.#llmSuggestion = {
        chatId,
        fullText,
        mode: mode === 'reply' ? 'reply' : 'continue',
        gen: expectedGen,
      };
      this.refresh({ skipLlmSchedule: true });
    }
  }

  async #consumeLocalStream(chatId, reqText, expectedGen, abort) {
    const res = await this.#apiFetch('/v1/predict/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId, draft: reqText }),
      signal: abort.signal,
    });
    if (!res.ok) return null;

    const ct = res.headers?.get?.('content-type') ?? '';
    if (!ct.includes('text/event-stream') || !res.body || typeof res.body.getReader !== 'function') {
      const data = await res.json();
      if (expectedGen !== this.#llmGen || abort.signal.aborted) return null;
      const suffix = typeof data?.suffix === 'string' && data.suffix.length > 0 ? data.suffix : null;
      if (suffix) {
        this.#applyStreamedSuggestion(chatId, reqText, suffix, data?.mode ?? (reqText ? 'continue' : 'reply'), expectedGen, data?.model, data?.source ?? null);
      }
      return suffix ? { suffix, choices: reqText.length === 0 ? [suffix] : [] } : null;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    let finalSuffix = null;
    let finalMode = reqText.length === 0 ? 'reply' : 'continue';
    let finalModel = null;
    let finalSource = null;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (expectedGen !== this.#llmGen || abort.signal.aborted) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          return null;
        }
        sseBuf += decoder.decode(value, { stream: true });
        const frames = sseBuf.split('\n\n');
        sseBuf = frames.pop() ?? '';
        for (const frame of frames) {
          for (const rawLine of frame.split('\n')) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            let ev;
            try {
              ev = JSON.parse(raw);
            } catch {
              continue;
            }
            if (ev?.model) finalModel = String(ev.model);
            if (ev?.source) finalSource = String(ev.source);
            if (ev?.mode) finalMode = ev.mode === 'reply' ? 'reply' : 'continue';
            const suffix = typeof ev?.suffix === 'string' && ev.suffix.length > 0 ? ev.suffix : null;
            if (ev?.done === true) {
              finalSuffix = suffix;
              if (suffix) {
                this.#applyStreamedSuggestion(chatId, reqText, suffix, finalMode, expectedGen, finalModel, finalSource);
              }
            } else if (suffix) {
              finalSuffix = suffix;
              this.#applyStreamedSuggestion(chatId, reqText, suffix, finalMode, expectedGen, finalModel, finalSource);
            }
          }
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
    return finalSuffix ? { suffix: finalSuffix, choices: reqText.length === 0 ? [finalSuffix] : [] } : null;
  }

  #launchContinueStream(chatId, expectedGen, { allowEmpty = false } = {}) {
    if (expectedGen !== this.#llmGen || !this.#isEligible() || this.#composing) return;
    if (this.#getChatId?.() !== chatId) return;
    const liveText = this.#input?.value ?? '';
    const liveCaret = this.#input?.selectionStart ?? liveText.length;
    if ((this.#input?.selectionEnd ?? liveCaret) !== liveCaret || !isAtEndOfLine(liveText, liveCaret)) return;
    const reqText = liveText;
    if (!allowEmpty && reqText.length === 0) return;
    const cacheKey = `local\u0000${chatId}\u0000${reqText}`;
    if (this.#llmDismissedKey === cacheKey) return;
    if (this.#llmCache.has(cacheKey)) {
      const cached = this.#llmCache.get(cacheKey);
      if (cached?.suffix) {
        this.#applyStreamedSuggestion(chatId, reqText, cached.suffix, reqText.length === 0 ? 'reply' : 'continue', expectedGen, null);
      }
      return;
    }

    if (this.#continueInFlight) {
      this.#continueInFlight.abort.abort();
      this.#continueInFlight = null;
    }
    const abort = new AbortController();
    const slot = { chatId, draft: reqText, gen: expectedGen, abort };
    this.#continueInFlight = slot;

    void (async () => {
      try {
        const finalRes = await this.#consumeLocalStream(chatId, reqText, expectedGen, abort);
        if (expectedGen !== this.#llmGen || abort.signal.aborted) return;
        if (this.#llmCache.size >= LLM_CACHE_LIMIT) this.#llmCache.clear();
        this.#llmCache.set(cacheKey, finalRes);
        if (finalRes?.suffix) {
          const curText = this.#input?.value ?? '';
          const fullText = reqText + finalRes.suffix;
          if (fullText.toLocaleLowerCase().startsWith(curText.toLocaleLowerCase())) {
            this.#continueQueued = null;
          }
        }
      } catch {
        // Aborted or backend unavailable — lower layers continue unaffected.
      } finally {
        if (this.#continueInFlight === slot) {
          this.#continueInFlight = null;
          const next = this.#continueQueued;
          this.#continueQueued = null;
          if (next && next.gen === this.#llmGen && next.chatId === this.#getChatId?.()) {
            this.#launchContinueStream(next.chatId, next.gen);
          }
        }
      }
    })();
  }

  #launchReplyLane(chatId, expectedGen) {
    if (expectedGen !== this.#llmGen || !this.#isEligible() || this.#composing) return;
    if (this.#getChatId?.() !== chatId) return;
    const backendForReq = this.#replyBackend;
    const cacheKey = `${backendForReq}\u0000${chatId}\u0000`;
    if (this.#llmDismissedKey === cacheKey) return;

    if (this.#llmCache.has(cacheKey)) {
      const cached = this.#llmCache.get(cacheKey);
      if (cached) {
        if (cached.choices?.length) {
          this.#replyChoices = { chatId, choices: [...cached.choices], index: 0, gen: expectedGen };
        } else if (cached.suffix) {
          this.#llmSuggestion = { chatId, fullText: cached.suffix, mode: 'reply', gen: expectedGen };
        }
        this.refresh({ skipLlmSchedule: true });
      }
      return;
    }

    if (backendForReq === 'local' && !this.#fastApiStatus.available) {
      this.#launchContinueStream(chatId, expectedGen, { allowEmpty: true });
      return;
    }

    // Reply lane: wait for the single authoritative /v1/predict response (which handles
    // server-side fallback to local Gemma if needed) instead of flashing a throwaway
    // single local chip that gets yanked away moments later by multi-choice replies.
    this.#cancelPendingReply();
    const abort = new AbortController();
    const slot = { chatId, gen: expectedGen, abort };
    this.#replyInFlight = slot;

    void (async () => {
      try {
        const res = await this.#apiFetch('/v1/predict', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chatId, draft: '', replyBackend: backendForReq }),
          signal: abort.signal,
        });
        if (!res.ok) return;
        const data = await res.json();
        if (expectedGen !== this.#llmGen || abort.signal.aborted) return;
        const choices = Array.isArray(data?.choices)
          ? data.choices.filter((c) => typeof c === 'string' && c.length > 0)
          : [];
        const suffix = typeof data?.suffix === 'string' && data.suffix.length > 0 ? data.suffix : choices[0] ?? null;
        if (this.#llmCache.size >= LLM_CACHE_LIMIT) this.#llmCache.clear();
        this.#llmCache.set(cacheKey, suffix ? { suffix, choices } : null);


        if (choices.length > 0 || suffix) {
          const allChoices = choices.length > 0 ? choices : [suffix];
          this.#replyChoices = { chatId, choices: allChoices, index: 0, gen: expectedGen };
          const curText = this.#input?.value ?? '';
          const curCaret = this.#input?.selectionStart ?? curText.length;
          const curBefore = curText.slice(0, curCaret);
          const matchesAny =
            curBefore.length === 0 ||
            allChoices.some(
              (c) => c.length > curBefore.length && c.toLocaleLowerCase().startsWith(curBefore.toLocaleLowerCase()),
            );
          if ((this.#input?.selectionEnd ?? curCaret) === curCaret && isAtEndOfLine(curText, curCaret) && matchesAny) {
            this.refresh({ skipLlmSchedule: true });
          }
        }
      } catch {
        // Aborted or reply backend unavailable — local lane already handled it.
      } finally {
        if (this.#replyInFlight === slot) {
          this.#replyInFlight = null;
        }
      }
    })();
  }

  #scheduleLlm(chatId, text, caret, rev, immediate = false) {
    if (typeof this.#apiFetch !== 'function' || !chatId) return;
    if (!isAtEndOfLine(text, caret)) return;
    if (text.trimStart().startsWith('/') || text.length > 400) return;

    const expectedGen = this.#llmGen;
    if (text.length === 0) {
      this.#launchReplyLane(chatId, expectedGen);
      return;
    }
    const useFastApi = this.#fastApiStatus.available === true;
    if (text.length < (useFastApi ? 3 : 2)) return;

    const cacheKey = `local\u0000${chatId}\u0000${text}`;
    if (this.#llmDismissedKey === cacheKey) return;
    if (this.#llmCache.has(cacheKey)) {
      const cached = this.#llmCache.get(cacheKey);
      if (cached?.suffix) {
        this.#applyStreamedSuggestion(chatId, text, cached.suffix, 'continue', expectedGen, null);
        return true;
      }
      return false;
    }

    // Isolated while-typing lane: NEVER blocked by #replyInFlight.
    if (
      this.#continueInFlight &&
      this.#continueInFlight.chatId === chatId &&
      this.#continueInFlight.gen === expectedGen
    ) {
      const divergedPartial =
        this.#llmSuggestion &&
        this.#llmSuggestion.chatId === chatId &&
        this.#llmSuggestion.gen === expectedGen &&
        !this.#llmSuggestion.fullText.toLocaleLowerCase().startsWith(text.toLocaleLowerCase());
      // Only keep an active stream if it was a real non-empty continuation that still prefixes live text
      // and has not already emitted a diverged partial.
      if (
        !divergedPartial &&
        this.#continueInFlight.draft.length > 0 &&
        text.toLocaleLowerCase().startsWith(this.#continueInFlight.draft.toLocaleLowerCase())
      ) {
        this.#continueQueued = { chatId, draft: text, caret, rev, gen: expectedGen };
        return;
      }
      this.#continueInFlight.abort.abort();
      this.#continueInFlight = null;
    }

    if (this.#continueDebounceTimer !== null) {
      clearTimeout(this.#continueDebounceTimer);
      this.#continueDebounceTimer = null;
    }
    const endsWithSpace = /\s$/u.test(text);
    const spaceTable = useFastApi ? FAST_API_DEBOUNCE_SPACE_MS : LLM_DEBOUNCE_SPACE_MS;
    const wordTable = useFastApi ? FAST_API_DEBOUNCE_WORD_MS : LLM_DEBOUNCE_WORD_MS;
    const delay = immediate
      ? 0
      : endsWithSpace
        ? (spaceTable[this.#sensitivity] ?? (useFastApi ? 130 : 40))
        : (wordTable[this.#sensitivity] ?? (useFastApi ? 190 : 75));
    if (delay === 0) {
      this.#launchContinueStream(chatId, expectedGen);
    } else {
      this.#continueDebounceTimer = setTimeout(() => {
        this.#continueDebounceTimer = null;
        this.#launchContinueStream(chatId, expectedGen);
      }, delay);
    }
  }

  /** Pre-warm and fetch empty-composer reply prediction(s) when opening a chat or receiving a message. */
  triggerReplyPrediction({ forceRefresh = false } = {}) {
    const input = this.#input;
    if (!input || this.#composing || !this.#isEligible()) return;
    if (input.value.length !== 0) return;
    const chatId = this.#getChatId?.();
    if (!chatId) return;
    if (forceRefresh) {
      this.#llmCache.delete(this.#llmCacheKey(chatId, ''));
      this.#llmCache.delete(`local\u0000${chatId}\u0000`);
    }
    this.#llmDismissedKey = null;
    this.#scheduleLlm(chatId, '', 0, this.#rev, true);
  }

  /** Silently warm server & client reply cache on hover, list load, or inbound WS so opening shows chips at 0 ms. */
  prefetchReply(chatId, { force = false } = {}) {
    if (typeof this.#apiFetch !== 'function' || !chatId) return;
    const canFast = this.#fastApiStatus.available === true;
    if (!canFast) return;
    const backendForReq = this.#replyBackend;
    const cacheKey = `${backendForReq}\u0000${chatId}\u0000`;
    if (force) {
      this.#llmCache.delete(cacheKey);
    } else if (this.#llmCache.has(cacheKey)) {
      return;
    }
    const now = Date.now();
    if (!force && now - (this.#prefetchTimes.get(chatId) ?? 0) < PREFETCH_COOLDOWN_MS) return;
    this.#prefetchTimes.set(chatId, now);
    void this.#apiFetch('/v1/predict', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId, draft: '', replyBackend: backendForReq }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data) return;
        const choices = Array.isArray(data?.choices)
          ? data.choices.filter((c) => typeof c === 'string' && c.length > 0)
          : [];
        const suffix = typeof data?.suffix === 'string' && data.suffix.length > 0 ? data.suffix : choices[0] ?? null;
        if (this.#llmCache.size >= LLM_CACHE_LIMIT) this.#llmCache.clear();
        this.#llmCache.set(cacheKey, suffix ? { suffix, choices } : null);
      })
      .catch(() => undefined);
  }

  #emitMetrics() {
    this.#onMetricsChange?.(this.getMetrics());
  }

  resetMetrics() {
    this.#metrics = { shown: 0, accepted: 0, dismissed: 0, savedChars: 0 };
    this.#lastCountedWordSlot = '';
    writeLocalMetrics(this.#metrics);
    this.#emitMetrics();
  }

  setSensitivity(level) {
    const next = normalizeSensitivity(level);
    if (next === this.#sensitivity) return;
    this.#sensitivity = next;
    if (typeof this.#backend.setThreshold === 'function') {
      this.#backend.setThreshold(sensitivityToThreshold(next));
    }
    this.#engine.invalidateCache();
    this.refresh();
  }

  syncScroll() {
    if (!this.#input || !this.#ghostInnerEl) return;
    this.#ghostInnerEl.style.transform = `translate(${-this.#input.scrollLeft}px, ${-this.#input.scrollTop}px)`;
  }

  getSuggestionView() {
    const current = this.#ghost;
    if (!current) return null;
    const chatId = this.#getChatId?.() ?? '';
    if (current.beforeCaret.length === 0) {
      const rc = this.#replyChoices;
      if (rc && rc.chatId === chatId && rc.gen === this.#llmGen && rc.choices.length > 0) {
        return {
          mode: 'reply',
          source: current.source,
          activeIndex: rc.index,
          items: rc.choices.map((text, index) => ({
            label: formatTouchChipLabel('', text),
            suffix: text,
            choiceIndex: index,
          })),
        };
      }
      const label = formatTouchChipLabel('', current.suffix);
      return label
        ? {
            mode: 'reply',
            source: current.source,
            activeIndex: 0,
            items: [{ label, suffix: current.suffix, choiceIndex: 0 }],
          }
        : null;
    }
    const label = formatTouchChipLabel(current.beforeCaret, current.suffix);
    return label
      ? {
          mode: 'continue',
          source: current.source,
          activeIndex: 0,
          items: [{ label, suffix: current.suffix, choiceIndex: current.choiceIndex ?? 0 }],
        }
      : null;
  }

  #renderGhost(next) {
    this.#ghost = next;
    const view = this.getSuggestionView();
    this.#onSuggestionChange?.(view);
    if (!this.#ghostEl || !this.#ghostPrefixEl || !this.#ghostSuffixEl) return;
    const suppressInline = !next || this.#isTouchMode?.() || (Boolean(this.#onSuggestionChange) && next.beforeCaret.length === 0);
    if (suppressInline) {
      this.#ghostEl.hidden = true;
      this.#ghostPrefixEl.textContent = '';
      this.#ghostSuffixEl.textContent = '';
      if (this.#ghostBadgeEl) {
        this.#ghostBadgeEl.hidden = true;
        this.#ghostBadgeEl.textContent = '';
      }
      this.#input?.classList.remove('has-empty-ghost');
      return;
    }
    this.#ghostPrefixEl.textContent = next.beforeCaret;
    this.#ghostSuffixEl.textContent = next.suffix;
    if (this.#ghostBadgeEl) {
      const showBadge = next.beforeCaret.length === 0 && (next.choiceCount ?? 1) > 1;
      this.#ghostBadgeEl.hidden = !showBadge;
      this.#ghostBadgeEl.textContent = showBadge ? ` ${(next.choiceIndex ?? 0) + 1}/${next.choiceCount} ↑↓` : '';
    }
    this.#ghostEl.hidden = false;
    this.#input?.classList.toggle('has-empty-ghost', next.beforeCaret.length === 0);
    this.syncScroll();
  }

  refresh({ skipLlmSchedule = false } = {}) {
    const input = this.#input;
    if (!input || this.#composing || !this.#isEligible()) {
      this.#cancelPendingLlm();
      this.#engine.clearDisplayed();
      this.#renderGhost(null);
      return;
    }
    const text = input.value;
    const start = input.selectionStart ?? text.length;
    const end = input.selectionEnd ?? text.length;
    if (start !== end) {
      this.#cancelPendingLlm();
      this.#engine.clearDisplayed();
      this.#renderGhost(null);
      return;
    }
    const prevDraft = this.#lastDraft;
    const wasDeleted = text.length < prevDraft.length;
    if (text !== this.#lastDraft || start !== this.#lastCaret) {
      this.#lastDraft = text;
      this.#lastCaret = start;
      this.#rev += 1;
      if (this.#llmDismissedKey && !this.#llmDismissedKey.endsWith(`\u0000${text}`)) {
        this.#llmDismissedKey = null;
      }
    }

    if (wasDeleted) {
      this.#cancelPendingContinue();
      this.#lastWordBase = null;
      if (this.#llmSuggestion && (this.#llmSuggestion.mode !== 'reply' || text.length === 0)) {
        this.#llmSuggestion = null;
      }
      if (text.length === 0) {
        this.#cancelPendingReply();
        this.#replyChoices = null;
      }
      this.#engine.clearDisplayed();
      this.#renderGhost(null);
      return;
    }

    const chatId = this.#getChatId?.() ?? '';

    // 1. Check projected/cached multi-word or multi-alternative reply suggestion first (0 ms projection!).
    const llmHit = chatId ? this.#projectLlm(chatId, text, start) : null;
    if (llmHit) {
      const slotKey = `llm\u0000${chatId}\u0000${llmHit.fullText ?? ''}`;
      if (slotKey !== this.#lastCountedWordSlot) {
        this.#lastCountedWordSlot = slotKey;
        this.#metrics.shown += 1;
        writeLocalMetrics(this.#metrics);
        this.#emitMetrics();
      }
      this.#renderGhost({
        suffix: llmHit.suffix,
        caret: start,
        beforeCaret: text.slice(0, start),
        source: 'llm',
        choiceIndex: llmHit.choiceIndex ?? 0,
        choiceCount: llmHit.choiceCount ?? 1,
      });
      return;
    }

    // 2. Empty draft with no reply suggestion yet: keep quiet (reply prediction is triggered explicitly on chat open / inbound).
    if (text.length === 0) {
      this.#engine.clearDisplayed();
      this.#renderGhost(null);
      return;
    }

    // 3. While typing:
    // - When fastApi (e.g. Fireworks UltraFast) is active, schedule debounced multi-word SSE
    //   continuations in parallel while WASM n-gram renders 0-ms single-word ghosts immediately.
    // - Otherwise, when a local base word LLM is available, blend 70/30 with WASM personal n-gram.
    if (!skipLlmSchedule && chatId && this.#fastApiStatus.available && isAtEndOfLine(text, start)) {
      if (this.#scheduleLlm(chatId, text, start, this.#rev, false)) {
        return;
      }
    }

    const ngramHit = this.#engine.resolve(text, start, this.#rev, true);
    const activeQuery = ngramHit?.query ?? this.#engine.getCurrentQuery();
    let baseHit = null;
    if (activeQuery && chatId && !this.#fastApiStatus.available && this.#wordBaseStatus.available) {
      const wbKey = `${chatId}\u0000${activeQuery.before}\u0000${activeQuery.prefix}`;
      if (this.#wordBaseCache.has(wbKey)) {
        baseHit = this.#wordBaseCache.get(wbKey);
      } else {
        const projected = this.#projectWordBase(chatId, activeQuery);
        if (projected) {
          // Keep typing through an already-predicted base word at 0 ms with zero flicker and no redundant HTTP call.
          baseHit = projected;
          this.#cancelPendingContinue();
        } else if (!skipLlmSchedule) {
          this.#scheduleWordBase(chatId, activeQuery);
        }
      }
    } else if (!activeQuery) {
      this.#lastWordBase = null;
    }

    const blendThreshold = Math.min(BLEND_SHOW_THRESHOLD, sensitivityToThreshold(this.#sensitivity) * NGRAM_BLEND_WEIGHT);
    const blended = blendPredictions(
      ngramHit ? { suffix: ngramHit.suffix, confidence: ngramHit.confidence } : null,
      baseHit,
      { threshold: blendThreshold },
    );
    if (!blended || !activeQuery) {
      this.#renderGhost(null);
      return;
    }
    // Count each unique word slot once while typing through a projected suggestion.
    const wordSlotKey = `${activeQuery.before}\u0000${activeQuery.wordStart}`;
    if (wordSlotKey !== this.#lastCountedWordSlot) {
      this.#lastCountedWordSlot = wordSlotKey;
      this.#metrics.shown += 1;
      writeLocalMetrics(this.#metrics);
      this.#emitMetrics();
    }
    this.#renderGhost({
      suffix: blended.suffix,
      caret: activeQuery.caret,
      beforeCaret: text.slice(0, activeQuery.caret),
      source: 'ngram',
    });
  }

  dismiss() {
    this.#cancelPendingLlm();
    if (this.#ghost) {
      this.#metrics.dismissed += 1;
      writeLocalMetrics(this.#metrics);
      this.#emitMetrics();
      const chatId = this.#getChatId?.() ?? '';
      if (chatId) {
        this.#llmDismissedKey = this.#llmCacheKey(chatId, this.#ghost.beforeCaret);
      }
    }
    this.#llmSuggestion = null;
    this.#replyChoices = null;
    this.#lastWordBase = null;
    this.#engine.dismiss();
    this.#renderGhost(null);
  }

  clear() {
    this.#cancelPendingLlm();
    this.#engine.clearDisplayed();
    this.#renderGhost(null);
  }

  resetScope() {
    this.#llmGen += 1;
    this.#cancelPendingLlm();
    this.#llmSuggestion = null;
    this.#replyChoices = null;
    this.#llmDismissedKey = null;
    this.#wordBaseCache.clear();
    this.#lastWordBase = null;
    this.#lastDraft = '';
    this.#lastCaret = -1;
    this.#rev = 0;
    this.#lastCountedWordSlot = '';
    this.#engine.resetScope();
    this.#renderGhost(null);
  }

  observeSubmitted(text) {
    this.#llmGen += 1;
    this.#cancelPendingLlm();
    this.#llmSuggestion = null;
    this.#replyChoices = null;
    this.#llmDismissedKey = null;
    this.#llmCache.clear();
    this.#wordBaseCache.clear();
    this.#lastWordBase = null;
    this.#lastCountedWordSlot = '';
    this.#engine.observeSubmitted(text);
    this.#renderGhost(null);
  }

  seedFromConversations(conversations, apiFetch) {
    if (typeof this.#backend.seedFromConversations === 'function') {
      void this.#backend.seedFromConversations(conversations, apiFetch).then((count) => {
        if (count > 0) {
          this.#engine.invalidateCache();
        }
      });
    }
  }

  wipe() {
    this.resetScope();
    this.#learnedMessages = 0;
    this.resetMetrics();
    if (typeof this.#backend.wipe === 'function') {
      this.#backend.wipe();
    }
  }

  acceptChoice(choiceIndex = 0) {
    const current = this.#ghost;
    if (!current || this.#composing || !this.#isEligible()) return false;
    const chatId = this.#getChatId?.() ?? '';
    if (
      current.beforeCaret.length === 0 &&
      this.#replyChoices &&
      this.#replyChoices.chatId === chatId &&
      this.#replyChoices.gen === this.#llmGen &&
      Number.isInteger(choiceIndex) &&
      choiceIndex >= 0 &&
      choiceIndex < this.#replyChoices.choices.length
    ) {
      const chosen = this.#replyChoices.choices[choiceIndex];
      if (!chosen) return false;
      this.#replyChoices.index = choiceIndex;
      this.#ghost = {
        ...current,
        suffix: chosen,
        choiceIndex,
        choiceCount: this.#replyChoices.choices.length,
      };
    }
    return this.accept({ wordOnly: false });
  }

  accept({ wordOnly = false } = {}) {
    const input = this.#input;
    const current = this.#ghost;
    if (!input || !current || this.#composing || !this.#isEligible()) return false;
    const liveValue = input.value;
    const liveCaret = input.selectionStart ?? liveValue.length;
    if (
      (input.selectionEnd ?? liveCaret) !== liveCaret ||
      liveCaret !== current.caret ||
      liveValue.slice(0, liveCaret) !== current.beforeCaret
    ) {
      this.clear();
      return false;
    }
    const chunk = wordOnly ? takeNextWordChunk(current.suffix) : current.suffix;
    if (!chunk) return false;
    const isFullAccept = chunk === current.suffix;
    const appendSpace = isFullAccept && current.source === 'ngram' && shouldAppendTrailingSpace(liveValue, liveCaret, chunk);
    const insertion = chunk + (appendSpace ? ' ' : '');

    if (isFullAccept) {
      this.#metrics.accepted += 1;
      this.#metrics.savedChars += chunk.length;
      this.#lastCountedWordSlot = '';
      this.#llmSuggestion = null;
      this.#replyChoices = null;
    } else {
      this.#metrics.savedChars += chunk.length;
    }
    writeLocalMetrics(this.#metrics);
    this.#emitMetrics();

    this.clear();
    input.focus();
    input.setSelectionRange(liveCaret, liveCaret);
    if (!document.execCommand?.('insertText', false, insertion)) {
      input.setRangeText(insertion, liveCaret, liveCaret, 'end');
    }
    this.#lastDraft = input.value;
    this.#lastCaret = input.selectionStart ?? input.value.length;
    this.#onAccepted?.();
    return true;
  }
}
