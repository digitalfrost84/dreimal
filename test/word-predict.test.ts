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
    BaseWordPredictService,
    parseHealedWordCompletion,
    splitWordHeal,
} from '../src/base-word-predict.ts';
import {
    FastApiPredictService,
    parseFastReplyChoices,
    sanitizeFastContinuation,
} from '../src/fast-predict.ts';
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
import { blendPredictions, extractOutboundThreemaTexts, formatTouchChipLabel, normalizeSensitivity, parseConversationActivityMs, sensitivityToThreshold, takeNextWordChunk, WordCompletionEngine, WordPredictController } from '../web/word-predict.js';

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
            predictDisabled: false,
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
            predictDisabled: false,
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

    it('renders touch-mode suggestion chips without inline ghost text and accepts chosen alternatives', async () => {
        assert.equal(formatTouchChipLabel('', 'super danke'), 'super danke');
        assert.equal(formatTouchChipLabel('Ich komme ', 'dazu! 😊'), 'dazu! 😊');
        assert.equal(formatTouchChipLabel('Ich kom', 'me gleich'), 'komme gleich');
        assert.equal(formatTouchChipLabel('Alles klar', ', mache ich!'), ', mache ich!');

        const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
        assert.ok(html.includes('id="composer-predict-bar"'), 'expected #composer-predict-bar in web/index.html');
        assert.ok(html.includes('role="group" aria-label="Textvorschläge"'), 'expected accessible group label on #composer-predict-bar');
        const css = fs.readFileSync(path.join(webDir, 'app.css'), 'utf8');
        assert.ok(css.includes('.composer-predict-chip') && css.includes('min-block-size: 44px'), 'expected 44px coarse-pointer touch target for prediction chips');

        const listeners = new Map<string, Array<() => void>>();
        const mockInput = {
            value: '',
            selectionStart: 0,
            selectionEnd: 0,
            scrollLeft: 0,
            scrollTop: 0,
            focused: false,
            classList: { toggle() {}, remove() {} },
            addEventListener(type: string, fn: () => void) {
                const arr = listeners.get(type) ?? [];
                arr.push(fn);
                listeners.set(type, arr);
            },
            focus() {
                this.focused = true;
            },
            setSelectionRange(start: number, end: number) {
                this.selectionStart = start;
                this.selectionEnd = end;
            },
            setRangeText(replacement: string, start: number, end: number) {
                this.value = this.value.slice(0, start) + replacement + this.value.slice(end);
                const caret = start + replacement.length;
                this.selectionStart = caret;
                this.selectionEnd = caret;
            },
        };
        const ghostEl = { hidden: true };
        const ghostInnerEl = { style: { transform: '' } };
        const ghostPrefixEl = { textContent: '' };
        const ghostSuffixEl = { textContent: '' };
        const ghostBadgeEl = { hidden: true, textContent: '' };

        type TouchSuggestionView = { mode: string; items: Array<{ label: string; suffix: string; choiceIndex: number }> };
        let lastView: TouchSuggestionView | null = null;
        const readView = (): TouchSuggestionView | null => lastView;
        let acceptedCount = 0;
        const stubBackend = {
            failed: false,
            complete: async (_before: string, prefix: string) =>
                prefix === 'kom' ? { suffix: 'me', confidence: 0.4 } : null,
            observe: () => undefined,
        };
        const stubApiFetch = async (url: string, init?: { body?: string }) => {
            if (url === '/v1/predict/status') {
                return {
                    ok: true,
                    json: async () => ({
                        available: true,
                        model: 'qwen3-0.6b-base',
                        wordBase: { available: true, model: 'qwen3-0.6b-base', circuit: 'closed' },
                    }),
                };
            }
            if (url === '/v1/predict/word') {
                const parsed = JSON.parse(init?.body ?? '{}') as { before?: string; prefix?: string };
                if (parsed.prefix === 'wahr') {
                    return { ok: true, json: async () => ({ suffix: 'scheinlich', confidence: 0.85, model: 'qwen3-0.6b-base' }) };
                }
                if (parsed.prefix === 'kom') {
                    return { ok: true, json: async () => ({ suffix: 'me', confidence: 0.8, model: 'qwen3-0.6b-base' }) };
                }
                return { ok: true, json: async () => ({ suffix: null }) };
            }
            if (url === '/v1/predict/stream') {
                const parsed = JSON.parse(init?.body ?? '{}') as { draft?: string };
                const suffix = parsed.draft === '' ? 'super danke' : '';
                const sse = `data: ${JSON.stringify({ suffix, done: true, mode: 'reply', source: 'local', model: 'qwen3-0.6b-base' })}\n\n`;
                const enc = new TextEncoder().encode(sse);
                let sent = false;
                return {
                    ok: true,
                    headers: new Headers({ 'content-type': 'text/event-stream' }),
                    body: {
                        getReader: () => ({
                            read: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: enc })),
                            cancel: async () => undefined,
                        }),
                    },
                };
            }
            return { ok: false, json: async () => ({}) };
        };

        const prevDoc = (globalThis as { document?: unknown }).document;
        (globalThis as { document?: unknown }).document = {};
        try {
            const ctrl = new WordPredictController({
                input: mockInput,
                ghostEl,
                ghostInnerEl,
                ghostPrefixEl,
                ghostSuffixEl,
                ghostBadgeEl,
                scopeKey: 'test-touch',
                replyBackend: 'local',
                getChatId: () => 'contact:E9SDXB6B',
                apiFetch: stubApiFetch,
                isTouchMode: () => true,
                isEligible: () => true,
                onSuggestionChange: (view: TouchSuggestionView | null) => {
                    lastView = view;
                },
                onAccepted: () => {
                    acceptedCount += 1;
                },
                backend: stubBackend,
            });
            await ctrl.refreshLocalStatus();

            ctrl.triggerReplyPrediction();
            await new Promise((r) => setTimeout(r, 30));

            assert.equal(ghostEl.hidden, true, 'touch mode must suppress inline ghost overlay');
            const replyView = readView();
            assert.ok(replyView && replyView.mode === 'reply', 'expected reply chip view on empty touch composer');
            assert.deepEqual(
                replyView.items.map((i) => i.label),
                ['super danke'],
            );

            assert.equal(ctrl.acceptChoice(0), true);
            assert.equal(mockInput.value, 'super danke');
            assert.equal(acceptedCount, 1);
            assert.equal(readView(), null);

            // While typing: 70/30 base-word + n-gram blend returns a single high-confidence word
            ctrl.resetScope();
            mockInput.value = 'Ich wahr';
            mockInput.selectionStart = mockInput.value.length;
            mockInput.selectionEnd = mockInput.value.length;
            ctrl.refresh();
            await new Promise((r) => setTimeout(r, 110));

            assert.equal(ghostEl.hidden, true, 'touch mode must keep inline ghost hidden during typing');
            const continueView = readView();
            assert.ok(continueView && continueView.mode === 'continue', 'expected single-word chip view');
            assert.equal(continueView.items[0]?.label, 'wahrscheinlich');
            assert.equal(ctrl.acceptChoice(0), true);
            assert.equal(mockInput.value, 'Ich wahrscheinlich ');
            assert.equal(readView(), null);

            // Deleting text must clear suggestions immediately and never re-propose the deleted suffix
            mockInput.value = 'Ich wahr';
            mockInput.selectionStart = mockInput.value.length;
            mockInput.selectionEnd = mockInput.value.length;
            ctrl.refresh();
            await new Promise((r) => setTimeout(r, 110));
            assert.equal(readView(), null, 'backspacing must suppress re-proposing deleted suffix');

            // Typing a new word resumes blended prediction; clearing the whole composer leaves zero stale recommendations
            mockInput.value = 'Ich komme bald kom';
            mockInput.selectionStart = mockInput.value.length;
            mockInput.selectionEnd = mockInput.value.length;
            ctrl.refresh();
            await new Promise((r) => setTimeout(r, 110));
            const nextContinue = readView();
            assert.ok(nextContinue && nextContinue.items[0]?.label === 'komme');

            mockInput.value = '';
            mockInput.selectionStart = 0;
            mockInput.selectionEnd = 0;
            ctrl.refresh();
            await new Promise((r) => setTimeout(r, 60));
            assert.equal(readView(), null, 'deleting all text must clear suggestion bar completely');

            // Typing again resumes fresh predictions and dismiss() clears them cleanly
            mockInput.value = 'Ich wahr';
            mockInput.selectionStart = mockInput.value.length;
            mockInput.selectionEnd = mockInput.value.length;
            ctrl.refresh();
            await new Promise((r) => setTimeout(r, 110));
            assert.ok(readView() !== null);
            ctrl.dismiss();
            assert.equal(readView(), null);
        } finally {
            if (prevDoc === undefined) {
                delete (globalThis as { document?: unknown }).document;
            } else {
                (globalThis as { document?: unknown }).document = prevDoc;
            }
        }
    });

    it('serves 3-choice replies, cached hits, and SSE continuations via FastApiPredictService with 0600 key enforcement', async () => {
        assert.deepEqual(
            parseFastReplyChoices('1. "Geil, danke"\n- Läuft also\nIch: Perfekt, passt!', 3),
            ['Geil, danke', 'Läuft also', 'Perfekt, passt!'],
        );
        assert.equal(sanitizeFastContinuation('  dazu!\nExtra line', 'Ich komme '), 'dazu!');
        assert.equal(sanitizeFastContinuation('komme gleich', 'Ich kom'), 'me gleich');
        assert.equal(sanitizeFastContinuation('mitbringen wenn du gehst', 'kannst du was mitbringen'), ' wenn du gehst');
        assert.equal(sanitizeFastContinuation('mitbringen', 'kannst du was mitbringen'), null);
        assert.equal(sanitizeFastContinuation('Ich komme gleich dazu', 'Ich komme '), 'gleich dazu');
        assert.equal(sanitizeFastContinuation('Tweet den Kontext', 'kannst du mir aus dem'), ' Tweet den Kontext');
        assert.equal(sanitizeFastContinuation('danke dir', 'Super,'), ' danke dir');
        assert.equal(sanitizeFastContinuation('! 😊', 'Super'), null);
        assert.equal(sanitizeFastContinuation('gleich vorbei und brin', 'Ich komme ', true), 'gleich vorbei und');
        assert.equal(sanitizeFastContinuation('wahrscheinlich', 'Ich komme ', true), 'wahrscheinlich');

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-fast-predict-'));
        const badKeyFile = path.join(tmpDir, 'bad.key');
        fs.writeFileSync(badKeyFile, 'test-secret-key\n', { mode: 0o644 });
        fs.chmodSync(badKeyFile, 0o644);
        assert.equal(
            new FastApiPredictService({
                baseUrl: 'http://127.0.0.1:18899/v1',
                model: 'fast-model',
                apiKeyFile: badKeyFile,
            }).getStatus().available,
            false,
            'FastApiPredictService must stay disabled unless enabled: true is explicitly set',
        );
        assert.throws(
            () =>
                new FastApiPredictService({
                    enabled: true,
                    baseUrl: 'http://127.0.0.1:18899/v1',
                    model: 'fast-model',
                    apiKeyFile: badKeyFile,
                }),
            /unsafe permissions/i,
        );

        const goodKeyFile = path.join(tmpDir, 'good.key');
        fs.writeFileSync(goodKeyFile, 'test-secret-key\n', { mode: 0o600 });

        const http = await import('node:http');
        let replyHits = 0;
        let seenReasoningEffort: unknown = null;
        let seenAuth = '';
        const mockApi = http.createServer(async (req, res) => {
            seenAuth = String(req.headers.authorization ?? '');
            let rawBody = '';
            for await (const chunk of req) rawBody += chunk.toString();
            const parsed = JSON.parse(rawBody) as { stream?: boolean; reasoning_effort?: string };
            seenReasoningEffort = parsed.reasoning_effort;
            if (parsed.stream) {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'gleich ' } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'da!' } }] })}\n\n`);
                res.write('data: [DONE]\n\n');
                res.end();
                return;
            }
            replyHits += 1;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
                JSON.stringify({
                    choices: [{ message: { content: 'Geil, danke\nLäuft also\nPerfekt, passt' } }],
                }),
            );
        });
        await new Promise<void>((r) => mockApi.listen(0, '127.0.0.1', () => r()));
        const apiPort = (mockApi.address() as { port: number }).port;

        const fastPredict = new FastApiPredictService({
            enabled: true,
            baseUrl: `http://127.0.0.1:${apiPort}/v1`,
            model: 'accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast',
            apiKeyFile: goodKeyFile,
            reasoningEffort: 'none',
        });

        const msgs = [
            {
                id: 'm1',
                chatId: 'contact:ECHOECHO',
                ordinal: 1,
                kind: 'regular' as const,
                direction: 'inbound' as const,
                sender: { type: 'contact' as const, name: 'Echo' },
                text: 'Kam sauber an!',
                status: { createdAt: '2026-12-14T14:00:00Z' },
            },
        ];

        try {
            assert.equal(fastPredict.getStatus().available, true);
            const r1 = await fastPredict.predictReplies({ chatId: 'contact:ECHOECHO', messages: msgs });
            assert.ok(r1);
            assert.equal(r1.cached, false);
            assert.deepEqual(r1.choices, ['Geil, danke', 'Läuft also', 'Perfekt, passt']);
            assert.equal(seenReasoningEffort, 'none');
            assert.equal(seenAuth, 'Bearer test-secret-key');

            const r2 = await fastPredict.predictReplies({ chatId: 'contact:ECHOECHO', messages: msgs });
            assert.ok(r2);
            assert.equal(r2.cached, true);
            assert.equal(replyHits, 1, 'second identical reply lookup must hit in-memory cache');

            const partials: string[] = [];
            const cont = await fastPredict.predictStream({
                messages: msgs,
                draft: 'Bin ',
                onPartial: (p) => partials.push(p.suffix),
            });
            assert.ok(cont);
            assert.equal(cont.mode, 'continue');
            assert.equal(cont.suffix, 'gleich da!');
            assert.ok(partials.includes('gleich') && partials.includes('gleich da!'));
        } finally {
            fastPredict.close();
            await new Promise<void>((r) => mockApi.close(() => r()));
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('blends 70/30 base-word and n-gram predictions and suppresses finished or low-confidence words', () => {
        // Agreement sums weighted confidences (0.3 * 0.4 + 0.7 * 0.8 = 0.68)
        const agreed = blendPredictions({ suffix: 'me', confidence: 0.4 }, { suffix: 'me', confidence: 0.8 });
        assert.ok(agreed && agreed.suffix === 'me' && Math.abs(agreed.confidence - 0.68) < 1e-6);

        // Disagreement picks higher weighted score (0.7 * 0.5 = 0.35 > 0.3 * 0.9 = 0.27)
        const disagreed = blendPredictions({ suffix: 'mt', confidence: 0.9 }, { suffix: 'me', confidence: 0.5 });
        assert.ok(disagreed && disagreed.suffix === 'me');

        // Below 0.05 blend threshold stays silent
        assert.equal(blendPredictions({ suffix: 'xy', confidence: 0.1 }, null), null);
        assert.equal(blendPredictions(null, { suffix: 'xy', confidence: 0.04 }), null);

        // Token-healing split
        assert.deepEqual(splitWordHeal('Ich komme ', 'wahr'), { promptTail: 'Ich komme', target: ' wahr' });
        assert.deepEqual(splitWordHeal('Vielen ', ''), { promptTail: 'Vielen', target: ' ' });

        // Finished word (immediate boundary after target) returns null cleanly
        assert.equal(
            parseHealedWordCompletion({
                content: ' mitbringen?',
                target: ' mitbringen',
                prefix: 'mitbringen',
                probs: [{ token: ' mitbringen', logprob: -0.2 }, { token: '?', logprob: -0.05 }],
            }),
            null,
        );

        // High-confidence mid-word completion passes with calibrated post-prefix confidence
        const healed = parseHealedWordCompletion({
            content: ' supermarkt ',
            target: ' superm',
            prefix: 'superm',
            probs: [
                { token: ' superm', logprob: -9.5 },
                { token: 'arkt', logprob: -0.04 },
                { token: ' ', logprob: -0.02 },
            ],
        });
        assert.ok(healed && healed.suffix === 'arkt' && healed.confidence > 0.9);

        // BaseWordPredictService rejects non-loopback endpoints
        assert.throws(() => new BaseWordPredictService({ baseUrl: 'https://api.example.com' }));

        // Case-insensitive agreement prefers base-model German capitalization ("Dank" over lowercase "dank")
        const cased = blendPredictions({ suffix: 'dank', confidence: 0.28 }, { suffix: 'Dank', confidence: 0.96 });
        assert.ok(cased && cased.suffix === 'Dank');

        // Active sensitivity custom threshold does not clip valid WASM hits
        const activeHit = blendPredictions({ suffix: 'en', confidence: 0.08 }, null, { threshold: 0.018 });
        assert.ok(activeHit && activeHit.suffix === 'en');

        // Mid-word cutoff without boundary char is rejected cleanly
        assert.equal(
            parseHealedWordCompletion({
                content: ' Benachrichtige',
                target: ' Benachrichtig',
                prefix: 'Benachrichtig',
                probs: [{ token: ' Benachrichtig', logprob: -3.0 }, { token: 'e', logprob: -0.1 }],
            }),
            null,
        );

        // Low-probability mid-word hallucination is not inflated to 0.45 or 1.0
        const halluc = parseHealedWordCompletion({
            content: ' Autocomplication,',
            target: ' Autocompl',
            prefix: 'Autocompl',
            probs: [
                { token: ' ', logprob: -5.1 },
                { token: 'Auto', logprob: -18.0 },
                { token: 'comp', logprob: -12.0 },
                {
                    token: 'lication',
                    logprob: -5.39,
                    top_logprobs: [
                        { token: 'ensation', logprob: -1.7 },
                        { token: 'lication', logprob: -5.39 },
                    ],
                },
                { token: ',', logprob: -5.1 },
            ],
        });
        assert.ok(!halluc || halluc.confidence < 0.35, `expected hallucination confidence < 0.35, got ${halluc?.confidence}`);
        const blendVsWasm = blendPredictions({ suffix: 'ete', confidence: 1.0 }, halluc);
        assert.equal(blendVsWasm?.suffix, 'ete');

        // Punctuation + space allows next-word prediction, while URLs stay blocked
        assert.deepEqual(extractWordCompletionQuery('Ja gerne, ', 10), {
            before: 'Ja gerne, ',
            prefix: '',
            wordStart: 10,
            caret: 10,
        });
        assert.equal(extractWordCompletionQuery('https://example.com. ', 21), null);
    });

    it('heals first-word leading space, scales n_predict for long German prefixes, projects wordBase hits, and honors predictDisabled kill-switch', async () => {
        const seenPayloads: Array<{ prompt: string; grammar: string; n_predict: number }> = [];
        const http = await import('node:http');
        const mockBase = http.createServer((req, res) => {
            if (req.url === '/v1/models') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ data: [{ id: 'qwen3-0.6b-base' }] }));
                return;
            }
            let raw = '';
            req.on('data', (c) => {
                raw += String(c);
            });
            req.on('end', () => {
                const parsed = JSON.parse(raw) as { prompt: string; grammar: string; n_predict: number };
                seenPayloads.push(parsed);
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(
                    JSON.stringify({
                        model: 'qwen3-0.6b-base',
                        content: parsed.grammar.includes('Zusammenfass') ? ' Zusammenfassung ' : ' Danke ',
                        completion_probabilities: parsed.grammar.includes('Zusammenfass')
                            ? [
                                  { token: ' Zusammenfass', logprob: -4.0 },
                                  { token: 'ung', logprob: -0.02 },
                                  { token: ' ', logprob: -0.01 },
                              ]
                            : [
                                  { token: ' Dan', logprob: -3.0 },
                                  { token: 'ke', logprob: -0.03 },
                                  { token: ' ', logprob: -0.01 },
                              ],
                    }),
                );
            });
        });
        await new Promise<void>((r) => mockBase.listen(0, '127.0.0.1', r));
        const basePort = (mockBase.address() as { port: number }).port;
        const baseSvc = new BaseWordPredictService({ baseUrl: `http://127.0.0.1:${basePort}` });

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-predict-disabled-'));
        const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
        const webguiTok = 'tok_webgui_disabled_test_1234567890';
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [
                {
                    id: 'gui',
                    scope: 'webgui',
                    tokenSha256Hex: crypto.createHash('sha256').update(webguiTok).digest('hex'),
                },
            ],
        });
        const dummyRuntime = {
            getHealth: () => ({ ready: true, state: 'ready', identity: 'TEST1234', connected: true }),
            listConversations: () => [],
            getConversation: (id: string) =>
                id === 'contact:ABCD1234'
                    ? { chatId: id, type: 'contact', displayName: 'Test', unreadCount: 0, totalMessageCount: 1, pinned: false, archived: false, isTyping: false }
                    : undefined,
            getMessages: () => [],
            listContacts: () => [],
            getAvatar: () => null,
            sendTextMessage: async () => ({ messageId: '1' }),
            sendFileMessage: async () => ({ messageId: '1' }),
            markRead: async () => undefined,
            onEvent: () => () => undefined,
        };
        // Fresh DB defaults to word prediction OFF
        assert.equal(meta.getUiPrefs().wordPredictEnabled, false);
        // Omitting predictDisabled defaults the server to prediction OFF (fail-closed opt-in)
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime: dummyRuntime as never,
            baseWordPredict: baseSvc,
            webDir,
            displayName: 'Test',
        });
        const { port } = await server.start();

        try {
            // 1. First-word BPE space healing + dynamic n_predict for long German compounds
            const firstWord = await baseSvc.completeWord({ messages: [], before: '', prefix: 'Dan' });
            assert.equal(firstWord?.suffix, 'ke');
            assert.ok(seenPayloads[0]!.prompt.endsWith('Ich:'), 'first-word prompt must end with Ich: without trailing space');
            assert.ok(seenPayloads[0]!.grammar.includes('" Dan"'), 'first-word grammar must include leading space');

            const longWord = await baseSvc.completeWord({ messages: [], before: 'Das ist eine ', prefix: 'Zusammenfass' });
            assert.equal(longWord?.suffix, 'ung');
            assert.ok(seenPayloads[1]!.n_predict >= 10, `expected n_predict >= 10 for long compound, got ${seenPayloads[1]!.n_predict}`);

            // 2. Zero-flicker projection for wordBase hits inside WordPredictController
            let wordBaseCalls = 0;
            const fakeInput = {
                value: 'Ich gehe in den Super',
                selectionStart: 21,
                selectionEnd: 21,
                scrollLeft: 0,
                scrollTop: 0,
                addEventListener() {},
                classList: { toggle() {}, remove() {} },
            };
            const ghostPrefixEl = { textContent: '' };
            const ghostSuffixEl = { textContent: '' };
            const ghostEl = { hidden: true };
            const ctrl = new WordPredictController({
                input: fakeInput,
                ghostEl,
                ghostInnerEl: { style: { transform: '' } },
                ghostPrefixEl,
                ghostSuffixEl,
                scopeKey: 'test',
                isEligible: () => true,
                isTouchMode: () => false,
                getChatId: () => 'contact:ABCD1234',
                apiFetch: async (url: string) => {
                    if (url === '/v1/predict/status') {
                        return { ok: true, json: async () => ({ available: true, wordBase: { available: true, model: 'qwen3-0.6b-base' }, fastApi: { available: false }, agy: { available: false } }) };
                    }
                    if (url === '/v1/predict/word') {
                        wordBaseCalls += 1;
                        return { ok: true, json: async () => ({ suffix: 'markt', confidence: 0.96 }) };
                    }
                    return { ok: false, json: async () => ({}) };
                },
                backend: { failed: false, complete: async () => null, observe() {} },
            });
            await ctrl.refreshLocalStatus();
            ctrl.refresh();
            await new Promise((r) => setTimeout(r, 150));
            assert.equal(wordBaseCalls, 1);
            assert.equal(ctrl.activeGhost?.suffix, 'markt');

            // Typing matching letters 'm' and 'a' projects at 0 ms with ZERO extra HTTP calls
            fakeInput.value = 'Ich gehe in den Superm';
            fakeInput.selectionStart = fakeInput.selectionEnd = fakeInput.value.length;
            ctrl.refresh();
            assert.equal(ctrl.activeGhost?.suffix, 'arkt');
            fakeInput.value = 'Ich gehe in den Superma';
            fakeInput.selectionStart = fakeInput.selectionEnd = fakeInput.value.length;
            ctrl.refresh();
            assert.equal(ctrl.activeGhost?.suffix, 'rkt');
            await new Promise((r) => setTimeout(r, 150));
            assert.equal(wordBaseCalls, 1, 'projected keystrokes must not trigger redundant /v1/predict/word calls');

            // 3. Server-side predictDisabled hard kill-switch blocks status and all predict routes
            const stRes = await fetch(`http://127.0.0.1:${port}/v1/predict/status`, {
                headers: { authorization: `Bearer ${webguiTok}` },
            });
            const stJson = (await stRes.json()) as { available: boolean; disabled?: boolean; fastApi?: { available: boolean }; agy?: { available: boolean }; wordBase?: { available: boolean } };
            assert.equal(stJson.available, false);
            assert.equal(stJson.disabled, true);
            assert.equal(stJson.fastApi?.available, false);
            assert.equal(stJson.wordBase?.available, false);

            const hitsBefore = seenPayloads.length;
            const wRes = await fetch(`http://127.0.0.1:${port}/v1/predict/word`, {
                method: 'POST',
                headers: { authorization: `Bearer ${webguiTok}`, 'content-type': 'application/json' },
                body: JSON.stringify({ chatId: 'contact:ABCD1234', before: '', prefix: 'Dan' }),
            });
            assert.deepEqual(await wRes.json(), { suffix: null, disabled: true });
            const pRes = await fetch(`http://127.0.0.1:${port}/v1/predict`, {
                method: 'POST',
                headers: { authorization: `Bearer ${webguiTok}`, 'content-type': 'application/json' },
                body: JSON.stringify({ chatId: 'contact:ABCD1234', draft: '', replyBackend: 'agy' }),
            });
            assert.deepEqual(await pRes.json(), { suffix: null, disabled: true });
            assert.equal(seenPayloads.length, hitsBefore, 'predictDisabled must not invoke upstream services');
        } finally {
            await server.close();
            baseSvc.close();
            await new Promise<void>((r) => mockBase.close(() => r()));
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('preempts stale BaseWordPredictService jobs and propagates HTTP client aborts via res.close without tripping the circuit', async () => {
        let upstreamHits = 0;
        let upstreamAborts = 0;
        let firstReqArrived!: () => void;
        const waitFirstReq = new Promise<void>((r) => {
            firstReqArrived = r;
        });
        let thirdReqArrived!: () => void;
        const waitThirdReq = new Promise<void>((r) => {
            thirdReqArrived = r;
        });
        let thirdReqAborted!: () => void;
        const waitThirdAbort = new Promise<void>((r) => {
            thirdReqAborted = r;
        });

        const http = await import('node:http');
        const mockBase = http.createServer((req, res) => {
            if (req.url === '/v1/models') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ data: [{ id: 'qwen3-0.6b-base' }] }));
                return;
            }
            let raw = '';
            req.on('data', (chunk) => {
                raw += String(chunk);
            });
            req.on('end', () => {
                upstreamHits += 1;
                const hit = upstreamHits;
                if (hit === 1 || hit === 3) {
                    res.once('close', () => {
                        if (!res.writableEnded) {
                            upstreamAborts += 1;
                            if (hit === 3) thirdReqAborted();
                        }
                    });
                    if (hit === 1) firstReqArrived();
                    if (hit === 3) thirdReqArrived();
                    // Hold open until preempted or client-aborted
                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(
                    JSON.stringify({
                        model: 'qwen3-0.6b-base',
                        content: ' mitbringen ',
                        completion_probabilities: [
                            { token: ' mitbr', logprob: -5.0 },
                            { token: 'ingen', logprob: -0.02 },
                            { token: ' ', logprob: -0.01 },
                        ],
                    }),
                );
            });
        });
        await new Promise<void>((r) => mockBase.listen(0, '127.0.0.1', r));
        const basePort = (mockBase.address() as { port: number }).port;

        const warnings: string[] = [];
        const baseService = new BaseWordPredictService({
            baseUrl: `http://127.0.0.1:${basePort}`,
            timeoutMs: 2500,
            logger: {
                info: () => undefined,
                warn: (m: unknown) => warnings.push(String(m)),
                error: (m: unknown) => warnings.push(String(m)),
            },
        });

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-word-abort-'));
        const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
        const webguiTok = 'tok_webgui_word_abort_test_1234567890';
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [
                {
                    id: 'gui',
                    scope: 'webgui',
                    tokenSha256Hex: crypto.createHash('sha256').update(webguiTok).digest('hex'),
                },
            ],
        });
        const dummyRuntime = {
            getHealth: () => ({ ready: true, state: 'ready', identity: 'TEST1234', connected: true }),
            listConversations: () => [],
            getConversation: (id: string) =>
                id === 'contact:ABCD1234'
                    ? { chatId: id, type: 'contact', displayName: 'Test', unreadCount: 0, totalMessageCount: 1, pinned: false, archived: false, isTyping: false }
                    : undefined,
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
            baseWordPredict: baseService,
            predictDisabled: false,
            webDir,
            displayName: 'Test',
        });
        const { port } = await server.start();

        try {
            // 1. Direct single-flight preemption: job #2 aborts in-flight job #1 immediately
            const p1 = baseService.completeWord({ messages: [], before: 'Ich komme ', prefix: 'wahr' });
            await waitFirstReq;
            const p2 = baseService.completeWord({ messages: [], before: 'Kannst du was ', prefix: 'mitbr' });
            const [r1, r2] = await Promise.all([p1, p2]);
            assert.equal(r1, null, 'preempted request must resolve cleanly to null');
            assert.ok(r2 && r2.suffix === 'ingen', 'newer request must succeed after preempting stale one');
            assert.equal((await baseService.getStatus()).circuit, 'closed');

            // 2. HTTP client abort on POST /v1/predict/word propagates via res.once('close') after body drain
            const clientAbort = new AbortController();
            const httpReq = fetch(`http://127.0.0.1:${port}/v1/predict/word`, {
                method: 'POST',
                headers: { authorization: `Bearer ${webguiTok}`, 'content-type': 'application/json' },
                body: JSON.stringify({ chatId: 'contact:ABCD1234', before: 'Das klappt ', prefix: 'viellei' }),
                signal: clientAbort.signal,
            }).catch(() => null);
            await waitThirdReq;
            clientAbort.abort();
            await Promise.race([
                waitThirdAbort,
                new Promise((_, reject) => setTimeout(() => reject(new Error('upstream was not aborted on client disconnect')), 1500)),
            ]);
            await httpReq;

            assert.ok(upstreamAborts >= 2, `expected both preempted and client-aborted upstream calls to cancel, got ${upstreamAborts}`);
            assert.equal(warnings.length, 0, `aborts/preemptions must not log failure warnings: ${warnings.join('; ')}`);
            assert.equal((await baseService.getStatus()).circuit, 'closed');
        } finally {
            await server.close();
            await new Promise<void>((r) => mockBase.close(() => r()));
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('streams while-typing fastApi continuations, logs privacy-safe usage, and honors healthy fastApi [SKIP]', async () => {
        const http = await import('node:http');
        const infoLogs: string[] = [];
        let fastCalls = 0;
        let seenIncludeUsage = false;
        const mockFast = http.createServer(async (req, res) => {
            fastCalls += 1;
            let raw = '';
            for await (const chunk of req) raw += chunk.toString();
            const parsed = JSON.parse(raw) as {
                stream?: boolean;
                stream_options?: { include_usage?: boolean };
                messages?: Array<{ content?: string }>;
            };
            if (parsed.stream) {
                seenIncludeUsage = parsed.stream_options?.include_usage === true;
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'komme gleich vorbei' }, finish_reason: 'stop' }] })}\n\n`);
                res.write(
                    `data: ${JSON.stringify({
                        choices: [],
                        usage: { prompt_tokens: 180, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 120 } },
                    })}\n\n`,
                );
                res.write('data: [DONE]\n\n');
                res.end();
                return;
            }
            // Reply mode returns [SKIP] to verify server short-circuits cleanly when fastApi is healthy
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
                JSON.stringify({
                    choices: [{ message: { content: '[SKIP]' } }],
                    usage: { prompt_tokens: 210, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 150 } },
                }),
            );
        });
        await new Promise<void>((r) => mockFast.listen(0, '127.0.0.1', () => r()));
        const fastPort = (mockFast.address() as { port: number }).port;

        const fastSvc = new FastApiPredictService(
            {
                enabled: true,
                baseUrl: `http://127.0.0.1:${fastPort}/v1`,
                model: 'accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast',
                apiKey: 'secret-test-key',
                reasoningEffort: 'none',
            },
            {
                info: (m: unknown) => infoLogs.push(String(m)),
                warn: () => undefined,
                error: () => undefined,
            },
        );


        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-fast-typing-'));
        const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
        const webguiTok = 'tok_webgui_fast_typing_test_1234567890';
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [
                {
                    id: 'gui',
                    scope: 'webgui',
                    tokenSha256Hex: crypto.createHash('sha256').update(webguiTok).digest('hex'),
                },
            ],
        });
        const dummyRuntime = {
            getHealth: () => ({ ready: true, state: 'ready', identity: 'TEST1234', connected: true }),
            listConversations: () => [],
            getConversation: (id: string) =>
                id === 'contact:ABCD1234'
                    ? { chatId: id, type: 'contact', displayName: 'Test', unreadCount: 0, totalMessageCount: 1, pinned: false, archived: false, isTyping: false }
                    : undefined,
            getMessages: () => [
                { id: '1', chatId: 'contact:ABCD1234', ordinal: 1, kind: 'regular', direction: 'inbound', sender: { type: 'contact', name: 'Test' }, text: 'Kommst du heute Abend?', status: { createdAt: '2026-12-15T18:00:00Z' } },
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
            fastPredict: fastSvc,
            predictDisabled: false,
            webDir,
            displayName: 'Test',
        });
        const { port } = await server.start();

        try {
            // 1. Healthy fastApi returning [SKIP] short-circuits cleanly without local fallback
            const skipRes = await fetch(`http://127.0.0.1:${port}/v1/predict`, {
                method: 'POST',
                headers: { authorization: `Bearer ${webguiTok}`, 'content-type': 'application/json' },
                body: JSON.stringify({ chatId: 'contact:ABCD1234', draft: '' }),
            });
            assert.deepEqual(await skipRes.json(), { suffix: null, source: 'fast-api' });

            // 2. WordPredictController with fastApi available uses /v1/predict/stream (never /v1/predict/word) and projects at 0 ms
            let streamCalls = 0;
            let wordBaseCalls = 0;
            const fakeInput = {
                value: 'Ich kom',
                selectionStart: 7,
                selectionEnd: 7,
                scrollLeft: 0,
                scrollTop: 0,
                addEventListener() {},
                classList: { toggle() {}, remove() {} },
            };
            const ctrl = new WordPredictController({
                input: fakeInput,
                ghostEl: { hidden: true },
                ghostInnerEl: { style: { transform: '' } },
                ghostPrefixEl: { textContent: '' },
                ghostSuffixEl: { textContent: '' },
                scopeKey: 'test-fast-typing',
                sensitivity: 'active',
                isEligible: () => true,
                isTouchMode: () => false,
                getChatId: () => 'contact:ABCD1234',
                apiFetch: async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => {
                    if (url === '/v1/predict/word') wordBaseCalls += 1;
                    if (url === '/v1/predict/stream') streamCalls += 1;
                    return fetch(`http://127.0.0.1:${port}${url}`, {
                        method: init?.method ?? 'GET',
                        headers: { ...(init?.headers ?? {}), authorization: `Bearer ${webguiTok}` },
                        body: init?.body,
                        signal: init?.signal,
                    });
                },
                backend: { failed: false, complete: async () => null, observe() {} },
            });

            await ctrl.refreshLocalStatus();
            ctrl.refresh();
            await new Promise((r) => setTimeout(r, 220));
            assert.equal(wordBaseCalls, 0, 'fastApi mode must not call local /v1/predict/word');
            assert.equal(streamCalls, 1, 'expected one debounced /v1/predict/stream call');
            assert.equal(seenIncludeUsage, true, 'stream request must ask Fireworks for usage metrics');
            assert.equal(ctrl.activeGhost?.suffix, 'me gleich vorbei');

            // Typing matching letters projects at 0 ms with ZERO extra stream requests
            fakeInput.value = 'Ich komme ';
            fakeInput.selectionStart = fakeInput.selectionEnd = fakeInput.value.length;
            ctrl.refresh();
            assert.equal(ctrl.activeGhost?.suffix, 'gleich vorbei');
            await new Promise((r) => setTimeout(r, 180));
            assert.equal(streamCalls, 1, 'projected typing must not fire redundant Fireworks calls');

            // Verify privacy-safe token usage logs without leaking draft text
            assert.ok(infoLogs.some((l) => l.includes('reply skip') && l.includes('inTok=210') && l.includes('cachedTok=150') && l.includes('outTok=2')));
            assert.ok(infoLogs.some((l) => l.includes('continue ok') && l.includes('inTok=180') && l.includes('cachedTok=120') && l.includes('outTok=5')));
            assert.ok(infoLogs.every((l) => !l.includes('vorbei') && !l.includes('Abend')), 'logs must stay content-free');
            assert.equal(fastCalls, 2);
        } finally {
            await server.close();
            fastSvc.close();
            await new Promise<void>((r) => mockFast.close(() => r()));
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
