import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { AuthEngine } from '../src/auth.ts';
import {
    buildGemmaPredictPrompt,
    LocalPredictService,
    sanitizePredictionSuffix,
    splitDraftForHealing,
} from '../src/local-predict.ts';
import { CoreMetaStore } from '../src/meta-store.ts';
import { ThreemaCoreServer } from '../src/server.ts';
// @ts-expect-error plain ESM browser module verified at runtime by Node 24
import { extractWordCompletionQuery } from '../web/word-predict-prose.js';
// @ts-expect-error plain ESM browser module verified at runtime by Node 24
import { extractOutboundThreemaTexts, normalizeSensitivity, parseConversationActivityMs, sensitivityToThreshold, takeNextWordChunk, WordCompletionEngine } from '../web/word-predict.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const webDir = path.join(repoRoot, 'web');

function createDeferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
        resolve = r;
    });
    return { promise, resolve };
}

describe('Threema WebGUI word-predict prose gate & state machine', () => {
    it('extracts German & English prose words and skips :emoji:, URLs, code, and mid-word carets', () => {
        const de = extractWordCompletionQuery('Kannst du bitte mal die Konf', 28);
        assert.deepEqual(de, {
            before: 'Kannst du bitte mal die ',
            prefix: 'Konf',
            wordStart: 24,
            caret: 28,
        });
        assert.equal(extractWordCompletionQuery('Wir kön', 7)?.prefix, 'kön');
        assert.equal(extractWordCompletionQuery('Hallo :smi', 10), null);
        assert.equal(extractWordCompletionQuery('Link https://example.com/te', 27), null);
        assert.equal(extractWordCompletionQuery('code `foo`', 9), null);
        assert.equal(extractWordCompletionQuery('hello world', 3), null);
    });

    it('enforces bounded 1-in-flight + 1-queued scheduling, projection, end-of-line guard, and stale fencing', async () => {
        const calls: Array<{ prefix: string; deferred: ReturnType<typeof createDeferred<{ suffix: string; confidence: number } | null>> }> = [];
        const backend = {
            failed: false,
            complete(_before: string, prefix: string) {
                const deferred = createDeferred<{ suffix: string; confidence: number } | null>();
                calls.push({ prefix, deferred });
                return deferred.promise;
            },
            observe() {},
        };
        let changes = 0;
        const engine = new WordCompletionEngine(backend, () => {
            changes += 1;
        });

        assert.equal(engine.resolve('die K', 5, 1, true), null);
        assert.equal(engine.resolve('die Ko', 6, 2, true), null);
        assert.equal(engine.resolve('die Kon', 7, 3, true), null);
        assert.deepEqual(calls.map((c) => c.prefix), ['K']);

        // Stale reply for rev 1 must be ignored; rev 2 was dropped, rev 3 pumped next
        calls[0]!.deferred.resolve({ suffix: 'arte', confidence: 0.7 });
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(changes, 0);
        assert.deepEqual(calls.map((c) => c.prefix), ['K', 'Kon']);

        calls[1]!.deferred.resolve({ suffix: 'figuration', confidence: 0.9 });
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(changes, 1);
        assert.equal(engine.resolve('die Kon', 7, 3, true)?.suffix, 'figuration');

        // Zero-flicker projection when typing 'f' before backend answers for 'Konf'
        assert.equal(engine.resolve('die Konf', 8, 4, true)?.suffix, 'iguration');

        // Trailing text on the same line suppresses ghost (no visual overlap in native textarea)
        assert.equal(engine.resolve('die Konf hier', 8, 5, true), null);

        // Chat switch / resetScope fences out any in-flight reply
        engine.resetScope();
        calls[2]!.deferred.resolve({ suffix: 'iguration', confidence: 0.95 });
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(changes, 1);
    });

    it('learns strictly from outbound non-status Threema messages and supports incremental afterMessageId slicing', () => {
        const texts = extractOutboundThreemaTexts([
            { id: '1', direction: 'inbound', kind: 'regular', text: 'Fremde Nachricht darf nicht gelernt werden' },
            { id: '2', direction: 'outbound', kind: 'status', text: 'Status ignorieren' },
            { id: '3', direction: 'outbound', kind: 'deleted', text: 'Gelöschte Nachricht ignorieren' },
            { id: '4', direction: 'outbound', kind: 'regular', text: 'Hi' },
            { id: '5', direction: 'outbound', kind: 'regular', text: '/command ignorieren' },
            { id: '6', direction: 'outbound', kind: 'regular', text: 'Bis später, ich schau mir das gleich an!' },
            { id: '7', direction: 'outbound', kind: 'regular', text: 'Das funktioniert super in Threema' },
        ]);
        assert.deepEqual(texts, [
            'Bis später, ich schau mir das gleich an!',
            'Das funktioniert super in Threema',
        ]);

        const incremental = extractOutboundThreemaTexts(
            [
                { id: '6', direction: 'outbound', kind: 'regular', text: 'Bis später, ich schau mir das gleich an!' },
                { id: '7', direction: 'outbound', kind: 'regular', text: 'Das funktioniert super in Threema' },
            ],
            { afterMessageId: '6' },
        );
        assert.deepEqual(incremental, ['Das funktioniert super in Threema']);

        assert.equal(
            parseConversationActivityMs({ lastActivityAt: '2026-12-13T16:00:00.000Z' }),
            Date.parse('2026-12-13T16:00:00.000Z'),
        );
        assert.equal(parseConversationActivityMs({ lastMessageTimestamp: 1700000000000 }), 1700000000000);
        assert.equal(parseConversationActivityMs({}), 0);

        assert.equal(normalizeSensitivity('conservative'), 'conservative');
        assert.equal(normalizeSensitivity('active'), 'active');
        assert.equal(normalizeSensitivity('unknown'), 'balanced');
        assert.ok(sensitivityToThreshold('active') < sensitivityToThreshold('balanced'));
        assert.ok(sensitivityToThreshold('balanced') < sensitivityToThreshold('conservative'));
    });
});

describe('Threema WebGUI WASM binary + bilingual EN+DE prior + server CSP', () => {
    it('instantiates shipped word-predict.wasm + web-prior-en-de.piwp and completes DE+EN words', async () => {
        const wasmBytes = fs.readFileSync(path.join(webDir, 'word-predict', 'word-predict.wasm'));
        const priorRaw = gunzipSync(fs.readFileSync(path.join(webDir, 'word-predict', 'web-prior-en-de.piwp')));
        assert.equal(priorRaw.subarray(0, 4).toString('ascii'), 'PIWP');

        const { instance } = await WebAssembly.instantiate(wasmBytes, {});
        const exp = instance.exports as {
            memory: WebAssembly.Memory;
            alloc: (len: number) => number;
            dealloc: (ptr: number, cap: number) => void;
            predictor_new: (ptr: number, len: number) => number;
            predictor_free: (h: number) => void;
            predictor_set_threshold: (h: number, threshold: number) => number;
            predictor_observe: (h: number, ptr: number, len: number) => number;
            predictor_complete: (h: number, bPtr: number, bLen: number, pPtr: number, pLen: number) => number;
            predictor_export: (h: number) => number;
            predictor_import: (h: number, ptr: number, len: number) => number;
            result_ptr: (h: number) => number;
            result_len: (h: number) => number;
        };

        const enc = new TextEncoder();
        const dec = new TextDecoder();
        const write = (bytes: Uint8Array) => {
            const ptr = exp.alloc(bytes.byteLength);
            new Uint8Array(exp.memory.buffer, ptr, bytes.byteLength).set(bytes);
            return { ptr, len: bytes.byteLength };
        };

        const pBuf = write(priorRaw);
        const handle = exp.predictor_new(pBuf.ptr, pBuf.len);
        exp.dealloc(pBuf.ptr, pBuf.len);
        assert.ok(handle > 0);

        const observe = (text: string) => {
            const b = write(enc.encode(text));
            assert.equal(exp.predictor_observe(handle, b.ptr, b.len), 1);
            exp.dealloc(b.ptr, b.len);
        };
        const complete = (before: string, prefix: string): string | null => {
            const bBytes = enc.encode(before);
            const pBytes = enc.encode(prefix);
            const b = bBytes.byteLength ? write(bBytes) : { ptr: 0, len: 0 };
            const p = write(pBytes);
            const ok = exp.predictor_complete(handle, b.ptr, b.len, p.ptr, p.len);
            if (b.ptr) exp.dealloc(b.ptr, b.len);
            exp.dealloc(p.ptr, p.len);
            if (ok !== 1) return null;
            const rPtr = exp.result_ptr(handle);
            const rLen = exp.result_len(handle);
            return dec.decode(new Uint8Array(exp.memory.buffer, rPtr + 4, rLen - 4));
        };

        try {
            assert.equal(complete('Wir ', 'könn'), 'en');
            assert.equal(complete('Kannst du ', 'bit'), 'te');
            assert.equal(complete('Please check the ', 'configur'), 'ation');

            observe('Treffen wir uns morgen am Hauptbahnhof?');
            observe('Ich bin gleich am Hauptbahnhof');
            assert.equal(complete('am ', 'Hauptbahn'), 'hof');

            assert.equal(exp.predictor_set_threshold(handle, 0.06), 1);
            assert.equal(exp.predictor_export(handle), 1);
            const snap = new Uint8Array(exp.memory.buffer, exp.result_ptr(handle), exp.result_len(handle)).slice();
            const sBuf = write(snap);
            assert.equal(exp.predictor_import(handle, sBuf.ptr, sBuf.len), 1);
            exp.dealloc(sBuf.ptr, sBuf.len);
            assert.equal(exp.predictor_set_threshold(handle, 0), 1);

            const corrupt = snap.slice();
            corrupt[corrupt.length - 1] = (corrupt[corrupt.length - 1] ?? 0) ^ 0xff;
            const cBuf = write(corrupt);
            assert.equal(exp.predictor_import(handle, cBuf.ptr, cBuf.len), 0);
            exp.dealloc(cBuf.ptr, cBuf.len);
        } finally {
            exp.predictor_free(handle);
        }
    });

    it('serves word-predict worker with worker-only wasm-unsafe-eval CSP and keeps main document CSP strict', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-wp-test-'));
        const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [
                {
                    id: 'gui',
                    scope: 'webgui',
                    tokenSha256Hex: crypto.createHash('sha256').update('test-token').digest('hex'),
                },
            ],
        });
        const dummyRuntime = {
            getHealth: () => ({ ready: true, state: 'ready', identity: 'TEST1234', connected: true }),
            listConversations: () => [],
            getMessages: () => [],
            listContacts: () => [],
            getAvatar: () => null,
            sendTextMessage: async () => ({ messageId: '1' }),
            sendFileMessage: async () => ({ messageId: '1' }),
            markRead: async () => undefined,
            onEvent: () => () => undefined,
        };
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime: dummyRuntime as never,
            webDir,
            displayName: 'Test',
        });
        const { port } = await server.start();
        try {
            const docRes = await fetch(`http://127.0.0.1:${port}/`);
            assert.equal(docRes.status, 200);
            const docCsp = docRes.headers.get('content-security-policy') ?? '';
            assert.ok(!docCsp.includes('wasm-unsafe-eval'), 'main document CSP must not relax to wasm-unsafe-eval');
            assert.ok(docCsp.includes('threema-predict'), 'main document CSP must allow threema-predict Trusted Types policy');

            const workerRes = await fetch(`http://127.0.0.1:${port}/word-predict-worker.js`);
            assert.equal(workerRes.status, 200);
            const workerCsp = workerRes.headers.get('content-security-policy') ?? '';
            assert.ok(workerCsp.includes("script-src 'self' 'wasm-unsafe-eval'"));
            assert.ok(workerCsp.includes("connect-src 'self'"));
            assert.ok(workerCsp.includes("worker-src 'none'"));

            const wasmRes = await fetch(`http://127.0.0.1:${port}/word-predict/word-predict.wasm`);
            assert.equal(wasmRes.status, 200);
            assert.equal(wasmRes.headers.get('content-type'), 'application/wasm');
            assert.ok((wasmRes.headers.get('cache-control') ?? '').includes('immutable'));
            const wasmBuf = new Uint8Array(await wasmRes.arrayBuffer());
            assert.deepEqual([...wasmBuf.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);

            const priorRes = await fetch(`http://127.0.0.1:${port}/word-predict/web-prior-en-de.piwp`);
            assert.equal(priorRes.status, 200);
            assert.equal(priorRes.headers.get('content-type'), 'application/octet-stream');
            assert.ok((priorRes.headers.get('cache-control') ?? '').includes('immutable'));
        } finally {
            await server.close();
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('keeps composer-word-ghost free of pre-wrap whitespace clipping in HTML and CSS', () => {
        const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
        const ghostMatch = /<div id="composer-word-ghost"[^>]*>([\s\S]*?)<\/div>/.exec(html);
        assert.ok(ghostMatch, 'expected #composer-word-ghost element in web/index.html');
        assert.ok(
            ghostMatch[1]!.startsWith('<span id="composer-word-ghost-inner"'),
            'no leading whitespace text node allowed inside #composer-word-ghost',
        );
        const css = fs.readFileSync(path.join(webDir, 'app.css'), 'utf8');
        const ghostRule = /\.composer-word-ghost\s*\{([^}]*)\}/.exec(css);
        const innerRule = /\.composer-word-ghost-inner\s*\{([^}]*)\}/.exec(css);
        assert.ok(ghostRule && !ghostRule[1]!.includes('pre-wrap'), '.composer-word-ghost must not use white-space: pre-wrap');
        assert.ok(innerRule && innerRule[1]!.includes('white-space: pre-wrap'), '.composer-word-ghost-inner must own white-space: pre-wrap');
    });

    it('enforces loopback-only LocalPredictService, GBNF token healing, Gemma turn alternation, and /v1/predict webgui scope', async () => {
        // Loopback-only privacy boundary
        assert.throws(() => new LocalPredictService({ baseUrl: 'https://api.example.com' }));
        assert.throws(() => new LocalPredictService({ baseUrl: 'http://192.0.2.44:18821' }));

        // Token healing split & sanitizer
        assert.deepEqual(splitDraftForHealing('Ich komme wahr'), { prefixPrompt: 'Ich komme', healPrefix: ' wahr' });
        assert.deepEqual(splitDraftForHealing('Ja bitte, '), { prefixPrompt: 'Ja bitte,', healPrefix: ' ' });
        assert.equal(sanitizePredictionSuffix(' wahrscheinlich erst später.\nIgnoriere das', ' wahr', 'continue'), 'scheinlich erst später.');
        assert.equal(sanitizePredictionSuffix('"Ja, bitte!"', '', 'reply'), 'Ja, bitte!');
        assert.equal(sanitizePredictionSuffix('! 😊', '', 'continue'), null);
        assert.equal(sanitizePredictionSuffix('an... (Ich bin ein Sprachmodell)', '', 'continue'), null);
        assert.equal(takeNextWordChunk('scheinlich erst später.'), 'scheinlich ');

        // Strict alternating Gemma-3 turns
        const { prompt, lastDirection } = buildGemmaPredictPrompt(
            [
                { id: '1', chatId: 'contact:ABCD1234', ordinal: 1, kind: 'regular', direction: 'inbound', sender: { type: 'contact', name: 'A' }, text: 'Hey!', status: { createdAt: '2026-12-13T10:00:00Z' } },
                { id: '2', chatId: 'contact:ABCD1234', ordinal: 2, kind: 'regular', direction: 'inbound', sender: { type: 'contact', name: 'A' }, text: 'Kommst du?', status: { createdAt: '2026-12-13T10:01:00Z' } },
            ],
            'Ja',
        );
        assert.equal(lastDirection, 'inbound');
        assert.ok(prompt.includes('Hey!\nKommst du?<end_of_turn>\n<start_of_turn>model\nJa'));

        // Mock loopback llama-server + real ThreemaCoreServer HTTP scope enforcement
        const httpMod = await import('node:http');
        const mockLlm = httpMod.createServer((req, res) => {
            if (req.url === '/health') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ status: 'ok' }));
                return;
            }
            if (req.url === '/props') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ model_alias: 'gemma-3-1b-it' }));
                return;
            }
            if (req.url === '/completion' && req.method === 'POST') {
                let raw = '';
                req.on('data', (c) => (raw += c));
                req.on('end', () => {
                    const body = JSON.parse(raw) as { grammar?: string };
                    const content = body.grammar ? ' wahrscheinlich erst um 19 Uhr.' : 'Ja, ich komme gleich!';
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ content }));
                });
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise<void>((r) => mockLlm.listen(0, '127.0.0.1', () => r()));
        const llmPort = (mockLlm.address() as { port: number }).port;

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-lpred-'));
        const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
        const webguiTok = 'webgui-pred-token-01';
        const assistTok = 'assist-pred-token-02';
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [
                { id: 'gui', scope: 'webgui', tokenSha256Hex: crypto.createHash('sha256').update(webguiTok).digest('hex') },
                { id: 'assist', scope: 'assist', tokenSha256Hex: crypto.createHash('sha256').update(assistTok).digest('hex') },
            ],
        });
        const dummyRuntime = {
            getHealth: () => ({ ready: true, state: 'ready', identity: 'TEST1234', connected: true }),
            listConversations: () => [],
            getConversation: (id: string) =>
                id === 'contact:ABCD1234' ? { chatId: id, type: 'contact', displayName: 'Test', unreadCount: 0, totalMessageCount: 1, pinned: false, archived: false, isTyping: false } : undefined,
            getMessages: () => [
                { id: '1', chatId: 'contact:ABCD1234', ordinal: 1, kind: 'regular', direction: 'inbound', sender: { type: 'contact', name: 'Test' }, text: 'Kommst du heute Abend vorbei?', status: { createdAt: '2026-12-13T16:00:00Z' } },
            ],
            listContacts: () => [],
            getAvatar: () => null,
            sendTextMessage: async () => ({ messageId: '1' }),
            sendFileMessage: async () => ({ messageId: '1' }),
            markRead: async () => undefined,
            onEvent: () => () => undefined,
        };
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime: dummyRuntime as never,
            localPredict: new LocalPredictService({ baseUrl: `http://127.0.0.1:${llmPort}` }),
            webDir,
            displayName: 'Test',
        });
        const { port } = await server.start();
        try {
            // Assist token MUST be denied (403)
            const denied = await fetch(`http://127.0.0.1:${port}/v1/predict`, {
                method: 'POST',
                headers: { authorization: `Bearer ${assistTok}`, 'content-type': 'application/json' },
                body: JSON.stringify({ chatId: 'contact:ABCD1234', draft: '' }),
            });
            assert.equal(denied.status, 403);

            // WebGUI status + reply prediction + multi-word continuation
            const statusRes = await fetch(`http://127.0.0.1:${port}/v1/predict/status`, {
                headers: { authorization: `Bearer ${webguiTok}` },
            });
            assert.equal(statusRes.status, 200);
            const statusJson = (await statusRes.json()) as { available: boolean; model: string };
            assert.equal(statusJson.available, true);
            assert.equal(statusJson.model, 'gemma-3-1b-it');

            const replyRes = await fetch(`http://127.0.0.1:${port}/v1/predict`, {
                method: 'POST',
                headers: { authorization: `Bearer ${webguiTok}`, 'content-type': 'application/json' },
                body: JSON.stringify({ chatId: 'contact:ABCD1234', draft: '' }),
            });
            assert.equal(replyRes.status, 200);
            const replyJson = (await replyRes.json()) as { suffix: string; mode: string };
            assert.equal(replyJson.mode, 'reply');
            assert.equal(replyJson.suffix, 'Ja, ich komme gleich!');

            const contRes = await fetch(`http://127.0.0.1:${port}/v1/predict`, {
                method: 'POST',
                headers: { authorization: `Bearer ${webguiTok}`, 'content-type': 'application/json' },
                body: JSON.stringify({ chatId: 'contact:ABCD1234', draft: 'Ich komme wahr' }),
            });
            assert.equal(contRes.status, 200);
            const contJson = (await contRes.json()) as { suffix: string; mode: string };
            assert.equal(contJson.mode, 'continue');
            assert.equal(contJson.suffix, 'scheinlich erst um 19 Uhr.');
        } finally {
            await server.close();
            await new Promise<void>((r) => mockLlm.close(() => r()));
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });


    it('streams tokens over /v1/predict/stream with zero-GBNF space continuations and suppresses noisy WASM repeats', async () => {
        // 1. Verify WASM next-word & noise guards on real compiled artifact
        const wasmBytes = fs.readFileSync(path.join(webDir, 'word-predict', 'word-predict.wasm'));
        const priorRaw = gunzipSync(fs.readFileSync(path.join(webDir, 'word-predict', 'web-prior-en-de.piwp')));
        const inst = await WebAssembly.instantiate(wasmBytes, {});
        const w = inst.instance.exports as Record<string, CallableFunction> & { memory: WebAssembly.Memory };
        const pPtr = w.alloc!(priorRaw.byteLength) as number;
        new Uint8Array(w.memory.buffer, pPtr, priorRaw.byteLength).set(priorRaw);
        const handle = w.predictor_new!(pPtr, priorRaw.byteLength) as number;
        w.dealloc!(pPtr, priorRaw.byteLength);
        assert.ok(handle > 0);
        w.predictor_set_threshold!(handle, 0.12);

        const callWasm = (fn: string, ...strs: string[]): string | null => {
            const allocs: Array<{ ptr: number; len: number }> = [];
            const args: number[] = [handle];
            for (const s of strs) {
                const buf = Buffer.from(s, 'utf8');
                const ptr = buf.byteLength > 0 ? (w.alloc!(buf.byteLength) as number) : 0;
                if (ptr) new Uint8Array(w.memory.buffer, ptr, buf.byteLength).set(buf);
                allocs.push({ ptr, len: buf.byteLength });
                args.push(ptr, buf.byteLength);
            }
            try {
                const ok = w[fn]!(...args) as number;
                if (ok !== 1) return null;
                const op = w.result_ptr!(handle) as number;
                const ol = w.result_len!(handle) as number;
                return Buffer.from(new Uint8Array(w.memory.buffer, op + 4, ol - 4)).toString('utf8');
            } finally {
                for (const a of allocs) if (a.ptr) w.dealloc!(a.ptr, a.len);
            }
        };

        // Regression guards from live Echo-Service trace
        assert.equal(callWasm('predictor_complete', 'gleich mal an ', 'und'), null);
        assert.equal(callWasm('predictor_complete', 'und melde ', 'm'), null);
        assert.equal(callWasm('predictor_complete', 'ein kurzes ', 'T'), null);
        assert.equal(callWasm('predictor_complete', 'Guten ', 'M'), 'orgen');
        assert.equal(callWasm('predictor_next_word', 'Vielen '), 'dank');
        assert.equal(callWasm('predictor_next_word', 'Thank '), 'you');
        assert.notEqual(callWasm('predictor_next_word', 'Ich bin '), 'ich');
        w.predictor_free!(handle);

        // Prose extractor supports trailing space after prose word for 0-ms next-word lookup
        const afterSpace = extractWordCompletionQuery('Vielen ', 7);
        assert.deepEqual(afterSpace, { before: 'Vielen ', prefix: '', wordStart: 7, caret: 7 });

        // 2. Verify /v1/predict/stream SSE token streaming & zero-GBNF on trailing space
        const httpMod = await import('node:http');
        let seenGrammarOnSpace: string | undefined = 'unset';
        const mockLlm = httpMod.createServer((req, res) => {
            if (req.url === '/completion' && req.method === 'POST') {
                let raw = '';
                req.on('data', (c) => (raw += c));
                req.on('end', () => {
                    const body = JSON.parse(raw) as { grammar?: string; stream?: boolean };
                    seenGrammarOnSpace = body.grammar;
                    res.writeHead(200, { 'content-type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({ content: ' gerne', stop: false })}\n\n`);
                    res.write(`data: ${JSON.stringify({ content: ' an!', stop: true, stopped_limit: false })}\n\n`);
                    res.end();
                });
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok', model_alias: 'gemma-3-1b-it' }));
        });
        await new Promise<void>((r) => mockLlm.listen(0, '127.0.0.1', () => r()));
        const llmPort = (mockLlm.address() as { port: number }).port;

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-stream-'));
        const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
        const webguiTok = 'webgui-stream-token-01';
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [{ id: 'gui', scope: 'webgui', tokenSha256Hex: crypto.createHash('sha256').update(webguiTok).digest('hex') }],
        });
        const dummyRuntime = {
            getHealth: () => ({ ready: true, state: 'ready', identity: 'TEST1234', connected: true }),
            listConversations: () => [],
            getConversation: (id: string) =>
                id === 'contact:ECHOECHO' ? { chatId: id, type: 'contact', displayName: 'Echo', unreadCount: 0, totalMessageCount: 1, pinned: false, archived: false, isTyping: false } : undefined,
            getMessages: () => [
                { id: '1', chatId: 'contact:ECHOECHO', ordinal: 1, kind: 'regular', direction: 'inbound', sender: { type: 'contact', name: 'Echo' }, text: 'Schau dir das mal an', status: { createdAt: '2026-12-13T16:00:00Z' } },
            ],
            listContacts: () => [],
            getAvatar: () => null,
            sendTextMessage: async () => ({ messageId: '1' }),
            sendFileMessage: async () => ({ messageId: '1' }),
            markRead: async () => undefined,
            onEvent: () => () => undefined,
        };
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime: dummyRuntime as never,
            localPredict: new LocalPredictService({ baseUrl: `http://127.0.0.1:${llmPort}` }),
            webDir,
            displayName: 'Test',
        });
        const { port } = await server.start();
        try {
            const streamRes = await fetch(`http://127.0.0.1:${port}/v1/predict/stream`, {
                method: 'POST',
                headers: { authorization: `Bearer ${webguiTok}`, 'content-type': 'application/json' },
                body: JSON.stringify({ chatId: 'contact:ECHOECHO', draft: 'Ich schau mir das ' }),
            });
            assert.equal(streamRes.status, 200);
            assert.ok((streamRes.headers.get('content-type') ?? '').includes('text/event-stream'));
            const rawSse = await streamRes.text();
            const events = rawSse
                .split('\n\n')
                .map((f) => f.trim())
                .filter((f) => f.startsWith('data:'))
                .map((f) => JSON.parse(f.slice(5).trim()) as { suffix?: string | null; partial?: boolean; done?: boolean });
            assert.equal(seenGrammarOnSpace, undefined, 'trailing space must skip CPU GBNF grammar');
            assert.ok(events.some((e) => e.partial === true && e.suffix === 'gerne'));
            assert.ok(events.some((e) => e.done === true && e.suffix === 'gerne an!'));
        } finally {
            await server.close();
            await new Promise<void>((r) => mockLlm.close(() => r()));
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
