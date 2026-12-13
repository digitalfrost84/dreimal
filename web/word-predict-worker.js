// Dedicated Web Worker for Threema WebGUI inline word-completion ghost text (WASM n-gram, EN+DE).
// Served under its own minimal-TCB CSP (script-src 'self' 'wasm-unsafe-eval'; connect-src 'self').
// IndexedDB holds only a derived, CRC32-verified snapshot cache; Threema chat history is the SoR.
'use strict';

const IDB_NAME = 'threema-word-predict-v1';
const IDB_STORE = 'snapshots';
const SNAPSHOT_SCHEMA = 3;
const PERSIST_DEBOUNCE_MS = 1200;
const MAX_PROMPT_BYTES = 16_000;
const MAX_WATERMARK_ENTRIES = 256;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let wasm = null;
let handle = 0;
let scopeKey = '';
let watermarks = Object.create(null);
let learnedMessages = 0;
let currentThreshold = 0.12;
let persistTimer = null;
let dirty = false;
let initializing = null;

function openIdb() {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readCachedState(key) {
  const db = await openIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onabort = () => db.close();
    } catch {
      db.close();
      resolve(null);
    }
  });
}

async function writeCachedState(key, record) {
  const db = await openIdb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(record, key);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

async function clearAllCachedState() {
  const db = await openIdb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

function normalizeWatermark(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const lastActivityMs = Number(raw.lastActivityMs);
  const newestMsgId = typeof raw.newestMsgId === 'string' ? raw.newestMsgId : '';
  const backfilled = raw.backfilled === true;
  if (!Number.isFinite(lastActivityMs) || lastActivityMs < 0) {
    return { lastActivityMs: 0, newestMsgId, backfilled };
  }
  return { lastActivityMs, newestMsgId, backfilled };
}

function pruneWatermarks(map) {
  const entries = Object.entries(map);
  if (entries.length <= MAX_WATERMARK_ENTRIES) return map;
  entries.sort((a, b) => Number(b[1]?.lastActivityMs ?? 0) - Number(a[1]?.lastActivityMs ?? 0));
  const next = Object.create(null);
  for (const [k, v] of entries.slice(0, MAX_WATERMARK_ENTRIES)) {
    next[k] = v;
  }
  return next;
}

async function gunzipIfNeeded(bytes) {
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('DecompressionStream unavailable');
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  }
  return bytes;
}

function writeBytesToWasm(bytes) {
  const len = bytes.byteLength;
  const ptr = wasm.alloc(len);
  new Uint8Array(wasm.memory.buffer, ptr, len).set(bytes);
  return { ptr, len };
}

function applyThreshold(threshold) {
  if (typeof threshold === 'number' && Number.isFinite(threshold) && threshold > 0 && threshold < 1) {
    currentThreshold = threshold;
  }
  if (wasm && handle && typeof wasm.predictor_set_threshold === 'function') {
    wasm.predictor_set_threshold(handle, currentThreshold);
  }
}

function observeText(text) {
  if (!wasm || !handle || typeof text !== 'string' || !text.trim()) return false;
  const encoded = textEncoder.encode(text.length > MAX_PROMPT_BYTES ? text.slice(0, MAX_PROMPT_BYTES) : text);
  if (encoded.byteLength === 0) return false;
  const { ptr, len } = writeBytesToWasm(encoded);
  try {
    return wasm.predictor_observe(handle, ptr, len) === 1;
  } finally {
    wasm.dealloc(ptr, len);
  }
}

function completeQuery(before, prefix) {
  if (!wasm || !handle || typeof prefix !== 'string') return null;
  if (prefix.length === 0) {
    if (typeof wasm.predictor_next_word !== 'function' || !before) return null;
    const beforeBytes = textEncoder.encode(before);
    if (beforeBytes.byteLength === 0) return null;
    const b = writeBytesToWasm(beforeBytes);
    try {
      const ok = wasm.predictor_next_word(handle, b.ptr, b.len);
      if (ok !== 1) return null;
      const outPtr = wasm.result_ptr(handle);
      const outLen = wasm.result_len(handle);
      if (!outPtr || outLen <= 4) return null;
      const view = new DataView(wasm.memory.buffer, outPtr, 4);
      const confidence = view.getFloat32(0, true);
      const suffix = textDecoder.decode(new Uint8Array(wasm.memory.buffer, outPtr + 4, outLen - 4));
      return suffix ? { suffix, confidence } : null;
    } finally {
      wasm.dealloc(b.ptr, b.len);
    }
  }
  const beforeBytes = before ? textEncoder.encode(before) : new Uint8Array(0);
  const prefixBytes = textEncoder.encode(prefix);
  const b = beforeBytes.byteLength > 0 ? writeBytesToWasm(beforeBytes) : { ptr: 0, len: 0 };
  const p = writeBytesToWasm(prefixBytes);
  try {
    const ok = wasm.predictor_complete(handle, b.ptr, b.len, p.ptr, p.len);
    if (ok !== 1) return null;
    const outPtr = wasm.result_ptr(handle);
    const outLen = wasm.result_len(handle);
    if (!outPtr || outLen <= 4) return null;
    const view = new DataView(wasm.memory.buffer, outPtr, 4);
    const confidence = view.getFloat32(0, true);
    const suffix = textDecoder.decode(new Uint8Array(wasm.memory.buffer, outPtr + 4, outLen - 4));
    return suffix ? { suffix, confidence } : null;
  } finally {
    if (b.ptr) wasm.dealloc(b.ptr, b.len);
    wasm.dealloc(p.ptr, p.len);
  }
}

function exportSnapshotBytes() {
  if (!wasm || !handle) return null;
  if (wasm.predictor_export(handle) !== 1) return null;
  const outPtr = wasm.result_ptr(handle);
  const outLen = wasm.result_len(handle);
  if (!outPtr || outLen === 0) return null;
  return new Uint8Array(wasm.memory.buffer, outPtr, outLen).slice();
}

function importSnapshotBytes(bytes) {
  if (!wasm || !handle || !(bytes instanceof Uint8Array) || bytes.byteLength === 0) return false;
  const { ptr, len } = writeBytesToWasm(bytes);
  try {
    return wasm.predictor_import(handle, ptr, len) === 1;
  } finally {
    wasm.dealloc(ptr, len);
  }
}

function schedulePersist() {
  dirty = true;
  if (persistTimer !== null) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void flushPersist();
  }, PERSIST_DEBOUNCE_MS);
}

async function flushPersist() {
  if (!dirty || !scopeKey || !wasm || !handle) return;
  dirty = false;
  const snapshot = exportSnapshotBytes();
  if (!snapshot) return;
  watermarks = pruneWatermarks(watermarks);
  await writeCachedState(scopeKey, {
    schema: SNAPSHOT_SCHEMA,
    updatedAt: Date.now(),
    learnedMessages,
    watermarks,
    snapshot,
  });
}

async function initEngine(params) {
  const nextScope = typeof params.scopeKey === 'string' && params.scopeKey ? params.scopeKey : 'default';
  const wasmUrl = String(params.wasmUrl ?? '');
  const priorUrl = String(params.priorUrl ?? '');
  if (!wasmUrl || !priorUrl) {
    throw new Error('Missing word-predict asset URLs');
  }
  const [wasmRes, priorRes] = await Promise.all([fetch(wasmUrl), fetch(priorUrl)]);
  if (!wasmRes.ok) throw new Error(`WASM fetch failed: ${wasmRes.status}`);
  if (!priorRes.ok) throw new Error(`Prior fetch failed: ${priorRes.status}`);
  const [wasmBuf, priorRawBuf] = await Promise.all([wasmRes.arrayBuffer(), priorRes.arrayBuffer()]);
  const priorBytes = await gunzipIfNeeded(new Uint8Array(priorRawBuf));
  if (
    priorBytes.byteLength < 32 ||
    priorBytes[0] !== 0x50 ||
    priorBytes[1] !== 0x49 ||
    priorBytes[2] !== 0x57 ||
    priorBytes[3] !== 0x50
  ) {
    throw new Error('Invalid PIWP prior header');
  }
  const instantiated = await WebAssembly.instantiate(wasmBuf, {});
  wasm = instantiated.instance.exports;

  const p = writeBytesToWasm(priorBytes);
  try {
    handle = wasm.predictor_new(p.ptr, p.len);
  } finally {
    wasm.dealloc(p.ptr, p.len);
  }
  if (!handle) throw new Error('predictor_new rejected prior');

  applyThreshold(params.threshold);

  scopeKey = nextScope;
  watermarks = Object.create(null);
  learnedMessages = 0;
  let restored = false;
  const cached = await readCachedState(scopeKey);
  if (
    cached &&
    cached.schema === SNAPSHOT_SCHEMA &&
    cached.snapshot instanceof Uint8Array &&
    importSnapshotBytes(cached.snapshot)
  ) {
    restored = true;
    applyThreshold(currentThreshold);
    if (typeof cached.learnedMessages === 'number' && Number.isFinite(cached.learnedMessages) && cached.learnedMessages >= 0) {
      learnedMessages = Math.floor(cached.learnedMessages);
    }
    if (cached.watermarks && typeof cached.watermarks === 'object') {
      for (const [k, v] of Object.entries(cached.watermarks)) {
        const norm = normalizeWatermark(v);
        if (norm) watermarks[k] = norm;
      }
    }
  }
  return { restored, learnedMessages, watermarks: { ...watermarks } };
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'init') {
    const reqId = msg.reqId;
    if (!initializing) {
      initializing = initEngine(msg).catch((err) => {
        initializing = null;
        throw err;
      });
    }
    initializing
      .then((info) => {
        self.postMessage(
          {
            type: 'ready',
            reqId,
            restored: info.restored,
            learnedMessages: info.learnedMessages,
            watermarks: info.watermarks,
          },
          [],
        );
      })
      .catch((err) => {
        self.postMessage({ type: 'error', reqId, message: err instanceof Error ? err.message : String(err) }, []);
      });
    return;
  }

  if (msg.type === 'setThreshold') {
    applyThreshold(msg.threshold);
    return;
  }

  if (msg.type === 'complete') {
    const reqId = msg.reqId;
    if (!wasm || !handle) {
      self.postMessage({ type: 'completeResult', reqId, result: null }, []);
      return;
    }
    try {
      const result = completeQuery(msg.before ?? '', msg.prefix ?? '');
      self.postMessage({ type: 'completeResult', reqId, result }, []);
    } catch {
      self.postMessage({ type: 'completeResult', reqId, result: null }, []);
    }
    return;
  }

  if (msg.type === 'observe') {
    if (!wasm || !handle) return;
    const prompts = Array.isArray(msg.prompts) ? msg.prompts : [];
    let learned = 0;
    for (const prompt of prompts) {
      if (observeText(prompt)) learned += 1;
    }
    if (learned > 0) {
      learnedMessages += learned;
      schedulePersist();
      self.postMessage({ type: 'stats', learnedMessages }, []);
    }
    return;
  }

  if (msg.type === 'syncChat') {
    const reqId = msg.reqId;
    if (!wasm || !handle) {
      self.postMessage({ type: 'synced', reqId, learned: 0, learnedMessages }, []);
      return;
    }
    const chatId = typeof msg.chatId === 'string' ? msg.chatId : '';
    const lastActivityMs = Number(msg.lastActivityMs ?? 0);
    const newestMsgId = typeof msg.newestMsgId === 'string' ? msg.newestMsgId : '';
    const backfilled = msg.backfilled === true;
    const prompts = Array.isArray(msg.prompts) ? msg.prompts : [];
    let learned = 0;
    for (const prompt of prompts) {
      if (observeText(prompt)) learned += 1;
    }
    if (learned > 0) {
      learnedMessages += learned;
    }
    if (chatId) {
      const prev = watermarks[chatId] ?? { lastActivityMs: 0, newestMsgId: '', backfilled: false };
      watermarks[chatId] = {
        lastActivityMs: Math.max(prev.lastActivityMs, Number.isFinite(lastActivityMs) ? lastActivityMs : 0),
        newestMsgId: newestMsgId || prev.newestMsgId,
        backfilled: prev.backfilled || backfilled,
      };
    }
    if (learned > 0 || chatId) {
      schedulePersist();
    }
    self.postMessage({ type: 'synced', reqId, learned, learnedMessages }, []);
    return;
  }

  if (msg.type === 'wipe') {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    dirty = false;
    watermarks = Object.create(null);
    learnedMessages = 0;
    void clearAllCachedState().finally(() => {
      if (wasm && handle) {
        wasm.predictor_free(handle);
        handle = 0;
      }
      self.postMessage({ type: 'wiped' }, []);
      self.close();
    });
  }
});
