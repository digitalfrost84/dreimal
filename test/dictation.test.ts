import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

import { AuthEngine } from '../src/auth.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import type { ThreemaRuntime } from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';
import { ProviderCircuitBreaker } from '../src/stt/circuit-breaker.ts';
import { DictationConfigStore } from '../src/stt/config-store.ts';
import { createElevenLabsSttProvider } from '../src/stt/providers/elevenlabs.ts';
import {
    createOpenAiCompatibleSttProvider,
    encodePcm16Wav,
    OPENAI_COMPAT_STT_PRESETS,
} from '../src/stt/providers/openai-compatible.ts';
import { SttRegistry } from '../src/stt/registry.ts';
import { DictationRelay } from '../src/stt/relay.ts';
import { cleanTranscript } from '../src/stt/transcript-cleanup.ts';
import type { SttProvider, SttSession } from '../src/stt/types.ts';

function createMinimalRuntime(): ThreemaRuntime {
    return {
        getStatus: () => ({
            state: 'ready',
            connected: true,
            ready: true,
            pinsLoaded: true,
            pinCount: 1,
            identity: 'TEST1234',
        }),
        listConversations: async () => [],
        getConversation: async () => null,
        getMessages: async () => [],
        sendTextMessage: async () => ({ threemaMsgId: 'm1' }),
        sendFileMessage: async () => ({ threemaMsgId: 'f1' }),
        markRead: async () => undefined,
        getMedia: async () => null,
        getAvatar: async () => null,
        onEvent: () => () => undefined,
        close: async () => undefined,
    };
}

function collectWsJson(ws: WebSocket): {
    readonly messages: Record<string, unknown>[];
    readonly waitFor: (predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
    readonly waitClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
} {
    const messages: Record<string, unknown>[] = [];
    const waiters: Array<{
        pred: (msg: Record<string, unknown>) => boolean;
        resolve: (msg: Record<string, unknown>) => void;
    }> = [];

    ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        messages.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i]!.pred(parsed)) {
                const w = waiters.splice(i, 1)[0]!;
                w.resolve(parsed);
            }
        }
    });

    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
    });

    return {
        messages,
        waitFor(predicate, timeoutMs = 3_000) {
            const existing = messages.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Timed out waiting for WS message')), timeoutMs);
                waiters.push({
                    pred: predicate,
                    resolve: (msg) => {
                        clearTimeout(timer);
                        resolve(msg);
                    },
                });
            });
        },
        waitClose(timeoutMs = 3_000) {
            return Promise.race([
                closePromise,
                new Promise<never>((_, reject) =>
                    setTimeout(() => reject(new Error('Timed out waiting for WS close')), timeoutMs),
                ),
            ]);
        },
    };
}

describe('ProviderCircuitBreaker (monotonic Closed -> Open -> Half-Open)', () => {
    it('opens after threshold failures, admits single half-open probe after cooldown, and closes on success', () => {
        let clock = 1000;
        const cb = new ProviderCircuitBreaker({ failureThreshold: 2, cooldownMs: 5000, nowMs: () => clock });

        assert.equal(cb.state, 'closed');
        assert.deepEqual(cb.tryAcquire(), { allowed: true, isProbe: false });
        cb.recordFailure();
        assert.equal(cb.state, 'closed');
        cb.recordFailure();
        assert.equal(cb.state, 'open');

        const blocked = cb.tryAcquire();
        assert.equal(blocked.allowed, false);

        clock += 5000;
        assert.equal(cb.state, 'half_open');
        assert.deepEqual(cb.tryAcquire(), { allowed: true, isProbe: true });
        // Second concurrent caller blocked while probe is in flight
        assert.equal(cb.tryAcquire().allowed, false);

        // Cancelled probe frees half_open slot without tripping back to open
        cb.releaseProbe();
        assert.deepEqual(cb.tryAcquire(), { allowed: true, isProbe: true });

        // Failed probe re-opens immediately
        cb.recordFailure();
        assert.equal(cb.state, 'open');

        clock += 5000;
        assert.deepEqual(cb.tryAcquire(), { allowed: true, isProbe: true });
        cb.recordSuccess();
        assert.equal(cb.state, 'closed');
        assert.equal(cb.consecutiveFailures, 0);
    });
});

describe('ElevenLabs Scribe Realtime Provider (hostile mock WS)', () => {
    let mockHttp: http.Server;
    let mockWss: WebSocketServer;
    let mockBaseUrl: string;
    let nextBehavior: 'normal' | 'reject401' | 'dropMidStream' | 'hangDrain' | 'vadAutoCommitThenSilent' = 'normal';
    let lastUpgradeReq: { url: string; apiKey: string | undefined } | null = null;
    let receivedChunks = 0;
    let receivedManualCommits = 0;

    before(async () => {
        mockHttp = http.createServer();
        mockWss = new WebSocketServer({ noServer: true });

        mockHttp.on('upgrade', (req, socket, head) => {
            lastUpgradeReq = {
                url: req.url ?? '',
                apiKey: typeof req.headers['xi-api-key'] === 'string' ? req.headers['xi-api-key'] : undefined,
            };
            if (nextBehavior === 'reject401') {
                socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n\r\n{"detail":"invalid"}');
                socket.destroy();
                return;
            }
            mockWss.handleUpgrade(req, socket, head, (ws) => {
                ws.send(JSON.stringify({ message_type: 'session_started', session_id: 'el-test-1' }));
                ws.on('message', (raw) => {
                    const msg = JSON.parse(raw.toString('utf8')) as {
                        message_type?: string;
                        audio_base_64?: string;
                        commit?: boolean;
                    };
                    if (msg.message_type !== 'input_audio_chunk') return;
                    if (msg.audio_base_64 && msg.audio_base_64.length > 0) {
                        receivedChunks++;
                        if (nextBehavior === 'dropMidStream') {
                            ws.terminate();
                            return;
                        }
                        if (nextBehavior === 'vadAutoCommitThenSilent') {
                            if (receivedChunks === 1) {
                                ws.send(JSON.stringify({ message_type: 'committed_transcript', text: 'Erster Satz.' }));
                            }
                            return;
                        }
                        ws.send(JSON.stringify({ message_type: 'partial_transcript', text: 'Hallo Welt' }));
                    }
                    if (msg.commit === true) {
                        receivedManualCommits++;
                        if (nextBehavior === 'hangDrain') {
                            return; // simulate hung provider during drain
                        }
                        // Emit both committed_transcript AND timestamp companion to prove echo dedupe!
                        ws.send(JSON.stringify({ message_type: 'committed_transcript', text: 'Hallo Welt!' }));
                        ws.send(
                            JSON.stringify({
                                message_type: 'committed_transcript_with_timestamps',
                                text: 'Hallo Welt!',
                            }),
                        );
                    }
                });
            });
        });

        await new Promise<void>((resolve) => mockHttp.listen(0, '127.0.0.1', resolve));
        const addr = mockHttp.address() as AddressInfo;
        mockBaseUrl = `ws://127.0.0.1:${addr.port}`;
    });

    after(async () => {
        await new Promise<void>((resolve) => mockWss.close(() => resolve()));
        await new Promise<void>((resolve) => mockHttp.close(() => resolve()));
    });

    it('streams pcm_16000, deduplicates timestamp echo, and closes early on lossless drain', async () => {
        nextBehavior = 'normal';
        receivedChunks = 0;
        const secretKey = 'el-super-secret-test-key-999';
        const provider = createElevenLabsSttProvider({
            resolveApiKey: () => secretKey,
            baseUrl: mockBaseUrl,
            defaultLanguage: 'de',
            keyterms: ['Threema', 'OpenClaw', 'threema'], // deduplicated case-insensitively
        });

        const partials: string[] = [];
        const finals: string[] = [];
        let readyCount = 0;
        let closedCount = 0;

        const session = provider.createSession({
            language: 'de',
            cleanup: 'clean',
            callbacks: {
                onReady: () => readyCount++,
                onPartial: (t) => partials.push(t),
                onTranscript: (t) => finals.push(t),
                onError: (err) => assert.fail(`Unexpected error: ${err.message}`),
                onClose: () => closedCount++,
            },
        });

        await session.connect(AbortSignal.timeout(3_000));
        assert.equal(readyCount, 1);
        assert.equal(lastUpgradeReq?.apiKey, secretKey);
        assert.match(lastUpgradeReq?.url ?? '', /audio_format=pcm_16000/);
        assert.match(lastUpgradeReq?.url ?? '', /model_id=scribe_v2_realtime/);
        assert.match(lastUpgradeReq?.url ?? '', /language_code=de/);
        assert.match(lastUpgradeReq?.url ?? '', /no_verbatim=true/);
        assert.match(lastUpgradeReq?.url ?? '', /filter_background_audio=true/);
        assert.ok(!(lastUpgradeReq?.url ?? '').includes('vad_silence_threshold_secs='));
        assert.match(lastUpgradeReq?.url ?? '', /keyterms=Threema&keyterms=OpenClaw/);

        session.pushPcm16(Buffer.alloc(3200));
        await new Promise((r) => setTimeout(r, 40));
        assert.deepEqual(partials, ['Hallo Welt']);

        const drainStart = Date.now();
        await session.finish(AbortSignal.timeout(3_000));
        const drainMs = Date.now() - drainStart;

        assert.ok(drainMs < 1_000, `Expected early lossless close (<1s), got ${drainMs}ms`);
        assert.deepEqual(finals, ['Hallo Welt!'], 'Timestamp companion echo must be deduplicated');
        assert.equal(closedCount, 1);
        assert.equal(receivedChunks, 1);
    });

    it('omits no_verbatim when cleanup mode is verbatim', async () => {
        nextBehavior = 'normal';
        const provider = createElevenLabsSttProvider({
            resolveApiKey: () => 'el-test-key',
            baseUrl: mockBaseUrl,
        });
        const session = provider.createSession({
            cleanup: 'verbatim',
            callbacks: {
                onReady: () => undefined,
                onPartial: () => undefined,
                onTranscript: () => undefined,
                onError: (err) => assert.fail(`Unexpected error: ${err.message}`),
                onClose: () => undefined,
            },
        });
        await session.connect(AbortSignal.timeout(3_000));
        assert.ok(!(lastUpgradeReq?.url ?? '').includes('no_verbatim=true'));
        session.cancel();
    });

    it('fails cleanly on HTTP 401 without leaking the API key in error messages', async () => {
        nextBehavior = 'reject401';
        const secretKey = 'sk_live_MUST_NEVER_LEAK_12345';
        const provider = createElevenLabsSttProvider({
            resolveApiKey: () => secretKey,
            baseUrl: mockBaseUrl,
        });

        const session = provider.createSession({
            callbacks: {
                onReady: () => assert.fail('Should not become ready on 401'),
                onPartial: () => undefined,
                onTranscript: () => undefined,
                onError: () => undefined,
                onClose: () => undefined,
            },
        });

        await assert.rejects(
            () => session.connect(AbortSignal.timeout(3_000)),
            (err: Error) => {
                assert.match(err.message, /HTTP 401/);
                assert.ok(!err.message.includes(secretKey), 'API key must never appear in error string');
                return true;
            },
        );
    });

    it('supports Scribe v3 Live (scribe_v3_live) with multilang_mode, secondary_languages, transcript_edit, and >100 keyterms', async () => {
        nextBehavior = 'normal';
        const manyKeyterms = Array.from({ length: 120 }, (_, i) => `Term${i}`);
        const provider = createElevenLabsSttProvider({
            resolveApiKey: () => 'el-v3-test-key',
            baseUrl: mockBaseUrl,
            modelId: 'scribe_v3_live',
            secondaryLanguages: ['de', 'en'],
            transcriptEdit: 'Format ISO dates',
            keyterms: manyKeyterms,
        });

        assert.equal(provider.id, 'elevenlabs-v3');
        assert.equal(provider.label, 'ElevenLabs Scribe v3');
        assert.equal(provider.defaultModel, 'scribe_v3_live');

        const session = provider.createSession({
            language: 'auto',
            cleanup: 'clean',
            callbacks: {
                onReady: () => undefined,
                onPartial: () => undefined,
                onTranscript: () => undefined,
                onError: (err) => assert.fail(`Unexpected error: ${err.message}`),
                onClose: () => undefined,
            },
        });
        await session.connect(AbortSignal.timeout(3_000));
        const parsed = new URL(`wss://example.com${lastUpgradeReq?.url ?? ''}`);
        assert.equal(parsed.searchParams.get('model_id'), 'scribe_v3_live');
        assert.equal(parsed.searchParams.get('multilang_mode'), 'true');
        assert.deepEqual(parsed.searchParams.getAll('secondary_languages'), ['de', 'en']);
        assert.equal(parsed.searchParams.get('transcript_edit'), 'Format ISO dates');
        assert.equal(parsed.searchParams.getAll('keyterms').length, 120);
        assert.equal(parsed.searchParams.get('filter_background_audio'), 'true');
        assert.equal(parsed.searchParams.get('vad_silence_threshold_secs'), null);
        session.cancel();
    });

    it('skips manual commit on stop when only silent trailing audio arrived after a VAD commit', async () => {
        nextBehavior = 'vadAutoCommitThenSilent';
        receivedChunks = 0;
        receivedManualCommits = 0;
        const provider = createElevenLabsSttProvider({
            resolveApiKey: () => 'el-test-key',
            baseUrl: mockBaseUrl,
            filterBackgroundAudio: false,
            vadSilenceThresholdSecs: 1.2,
        });

        const finals: string[] = [];
        let closedCount = 0;
        const session = provider.createSession({
            callbacks: {
                onReady: () => undefined,
                onPartial: () => undefined,
                onTranscript: (t) => finals.push(t),
                onError: (err) => assert.fail(`Unexpected error: ${err.message}`),
                onClose: () => closedCount++,
            },
        });

        await session.connect(AbortSignal.timeout(3_000));
        const parsed = new URL(`wss://example.com${lastUpgradeReq?.url ?? ''}`);
        assert.equal(parsed.searchParams.get('filter_background_audio'), 'false');
        assert.equal(parsed.searchParams.get('vad_silence_threshold_secs'), '1.2');

        // 1st chunk triggers mock VAD commit
        const loud = Buffer.alloc(3200);
        for (let i = 0; i < 1600; i++) loud.writeInt16LE(4000, i * 2);
        session.pushPcm16(loud);
        await new Promise((r) => setTimeout(r, 40));
        assert.deepEqual(finals, ['Erster Satz.']);

        // 2nd chunk is pure silence / low room noise arriving before Stop
        session.pushPcm16(Buffer.alloc(3200));
        await new Promise((r) => setTimeout(r, 20));

        await session.finish(AbortSignal.timeout(3_000));
        assert.equal(receivedManualCommits, 0, 'Must not force commit:true on silent tail after VAD commit');
        assert.deepEqual(finals, ['Erster Satz.']);
        assert.equal(closedCount, 1);
    });
});

describe('SttRegistry 0600 key-file enforcement', () => {
    it('refuses world-readable key files and accepts 0600 key files', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-stt-key-'));
        try {
            const unsafeFile = path.join(tmpDir, 'unsafe.key');
            fs.writeFileSync(unsafeFile, 'el-key-unsafe', { mode: 0o644 });
            fs.chmodSync(unsafeFile, 0o644);

            const badRegistry = new SttRegistry({
                config: {
                    enabled: true,
                    providers: { elevenlabs: { apiKeyFile: unsafeFile } },
                },
            });
            assert.equal(badRegistry.getStatus().enabled, false);
            assert.throws(() => badRegistry.resolveProvider()?.provider.isConfigured(), /unsafe permissions/);

            const safeFile = path.join(tmpDir, 'safe.key');
            fs.writeFileSync(safeFile, 'el-key-safe', { mode: 0o600 });
            fs.chmodSync(safeFile, 0o600);

            const okRegistry = new SttRegistry({
                config: {
                    enabled: true,
                    providers: { elevenlabs: { apiKeyFile: safeFile } },
                },
            });
            const status = okRegistry.getStatus();
            assert.equal(status.enabled, true);
            assert.equal(status.providers.length, 2);
            assert.equal(status.providers[0]?.id, 'elevenlabs');
            assert.equal(status.providers[0]?.model, 'scribe_v2_realtime');
            assert.equal(status.providers[0]?.available, true);
            assert.equal(status.providers[1]?.id, 'elevenlabs-v3');
            assert.equal(status.providers[1]?.model, 'scribe_v3_live');
            assert.equal(status.providers[1]?.available, true);
            assert.ok(!JSON.stringify(status).includes('el-key-safe'), 'Status must never leak secret');

            // Independent circuit breakers per provider (tripping v3 does not break v2)
            const v3Entry = okRegistry.resolveProvider('elevenlabs-v3')!;
            const v2Entry = okRegistry.resolveProvider('elevenlabs')!;
            assert.notEqual(v3Entry.breaker, v2Entry.breaker);
            v3Entry.breaker.recordFailure();
            v3Entry.breaker.recordFailure();
            v3Entry.breaker.recordFailure();
            assert.equal(v3Entry.breaker.state, 'open');
            assert.equal(v2Entry.breaker.state, 'closed');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('ThreemaCoreServer + DictationRelay HTTP/WS Auth, Bounds, Drain Timeout & Circuit Breaker', () => {
    const webguiToken = 'webgui-dictation-secret-token-01';
    const assistToken = 'assist-dictation-secret-token-02';
    let server: ThreemaCoreServer;
    let relay: DictationRelay;
    let meta: CoreMetaStore;
    let baseUrl: string;
    let wsBase: string;
    let mockMode: 'ok' | 'failConnect' | 'hangDrain' = 'ok';
    let providerConnects = 0;
    let providerCancels = 0;

    before(async () => {
        const mockProvider: SttProvider = {
            id: 'mock-stt',
            label: 'Mock Realtime STT',
            mode: 'realtime',
            defaultModel: 'mock-v1',
            isConfigured: () => true,
            createSession: ({ callbacks }): SttSession => {
                let cancelled = false;
                let receivedBytes = 0;
                return {
                    async connect() {
                        providerConnects++;
                        if (mockMode === 'failConnect') {
                            throw new Error('simulated upstream failure');
                        }
                        callbacks.onReady();
                    },
                    pushPcm16(frame: Buffer) {
                        if (cancelled) return;
                        receivedBytes += frame.length;
                        callbacks.onPartial(`gehört ${receivedBytes}B`);
                    },
                    async finish(signal: AbortSignal) {
                        if (mockMode === 'hangDrain') {
                            await new Promise<void>((resolve) => {
                                if (signal.aborted) return resolve();
                                signal.addEventListener('abort', () => resolve(), { once: true });
                            });
                            return;
                        }
                        if (!cancelled) {
                            callbacks.onTranscript('Finales Diktat');
                            callbacks.onClose();
                        }
                    },
                    cancel() {
                        if (!cancelled) {
                            cancelled = true;
                            providerCancels++;
                        }
                    },
                };
            },
        };

        const registry = new SttRegistry({
            config: { enabled: true, defaultProvider: 'mock-stt' },
            providers: [mockProvider],
            failureThreshold: 2,
            cooldownMs: 60_000,
        });
        relay = new DictationRelay({
            registry,
            maxConcurrentSessions: 2,
            drainTimeoutMs: 250,
            connectTimeoutMs: 1_000,
        });

        meta = new CoreMetaStore(':memory:');
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [
                { id: 'gui', tokenSha256Hex: sha256Hex(webguiToken), scope: 'webgui' },
                { id: 'assist', tokenSha256Hex: sha256Hex(assistToken), scope: 'assist' },
            ],
        });
        server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime: createMinimalRuntime(),
            dictation: relay,
            webDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web'),
        });
        const addr = await server.start();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        wsBase = `ws://127.0.0.1:${addr.port}`;
    });

    after(async () => {
        await server.close();
        meta.close();
    });

    it('enforces webgui-only scope, CSRF guard, Permissions-Policy, and Trusted Types headers', async () => {
        // Unauthenticated -> 401
        const r401 = await fetch(`${baseUrl}/v1/dictation/status`);
        assert.equal(r401.status, 401);

        // Assist scope -> 403 fail-closed
        const r403 = await fetch(`${baseUrl}/v1/dictation/status`, {
            headers: { authorization: `Bearer ${assistToken}` },
        });
        assert.equal(r403.status, 403);

        // WebGUI scope -> 200 + microphone=() on JSON API
        const r200 = await fetch(`${baseUrl}/v1/dictation/status`, {
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        assert.equal(r200.status, 200);
        assert.match(r200.headers.get('permissions-policy') ?? '', /microphone=\(\)/);
        const body = (await r200.json()) as { enabled: boolean; defaultProvider: string };
        assert.equal(body.enabled, true);
        assert.equal(body.defaultProvider, 'mock-stt');

        // HTML WebGUI allows microphone=(self) + threema-worklet Trusted Types
        const rHtml = await fetch(`${baseUrl}/`);
        assert.equal(rHtml.status, 200);
        assert.match(rHtml.headers.get('permissions-policy') ?? '', /microphone=\(self\)/);
        assert.match(rHtml.headers.get('content-security-policy') ?? '', /trusted-types threema-sw threema-worklet/);

        // Worklet & controller assets served from 'self'
        const rWorklet = await fetch(`${baseUrl}/dictation-worklet.js`);
        assert.equal(rWorklet.status, 200);
        assert.match(rWorklet.headers.get('content-type') ?? '', /javascript/);

        // WS /v1/dictation rejects assist token (403) and cross-site upgrade (403)
        await assert.rejects(
            () =>
                new Promise<void>((resolve, reject) => {
                    const ws = new WebSocket(`${wsBase}/v1/dictation`, {
                        headers: { authorization: `Bearer ${assistToken}` },
                    });
                    ws.once('open', () => {
                        ws.close();
                        resolve();
                    });
                    ws.once('error', reject);
                }),
            /403/,
        );

        await assert.rejects(
            () =>
                new Promise<void>((resolve, reject) => {
                    const ws = new WebSocket(`${wsBase}/v1/dictation`, {
                        headers: {
                            authorization: `Bearer ${webguiToken}`,
                            'sec-fetch-site': 'cross-site',
                        },
                    });
                    ws.once('open', () => {
                        ws.close();
                        resolve();
                    });
                    ws.once('error', reject);
                }),
            /403/,
        );
    });

    it('streams PCM16 -> partial -> lossless final commit -> clean close with zero leaked sessions', async () => {
        mockMode = 'ok';
        const ws = new WebSocket(`${wsBase}/v1/dictation`, {
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        const col = collectWsJson(ws);
        await new Promise<void>((resolve) => ws.once('open', resolve));

        ws.send(JSON.stringify({ type: 'start', language: 'de' }));
        const ready = await col.waitFor((m) => m.type === 'ready');
        assert.equal(ready.provider, 'mock-stt');
        assert.equal(relay.activeSessionCount, 1);

        ws.send(Buffer.alloc(3200));
        const partial = await col.waitFor((m) => m.type === 'partial');
        assert.equal(partial.text, 'gehört 3200B');

        ws.send(JSON.stringify({ type: 'stop' }));
        const finalMsg = await col.waitFor((m) => m.type === 'transcript');
        assert.equal(finalMsg.text, 'Finales Diktat');

        const closed = await col.waitFor((m) => m.type === 'closed');
        assert.equal(closed.reason, 'completed');
        await col.waitClose();
        assert.equal(relay.activeSessionCount, 0);
    });

    it('rejects malformed odd-length PCM16 frames, enforces max concurrency, and cleans up on drain timeout', async () => {
        // 1. Odd-length PCM16 frame
        mockMode = 'ok';
        const wsBad = new WebSocket(`${wsBase}/v1/dictation`, {
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        const colBad = collectWsJson(wsBad);
        await new Promise<void>((resolve) => wsBad.once('open', resolve));
        wsBad.send(JSON.stringify({ type: 'start' }));
        await colBad.waitFor((m) => m.type === 'ready');
        wsBad.send(Buffer.alloc(3)); // invalid odd PCM16 length
        const badErr = await colBad.waitFor((m) => m.type === 'error');
        assert.equal(badErr.code, 'INVALID_PCM16_FRAME');
        await colBad.waitClose();
        assert.equal(relay.activeSessionCount, 0);

        // 2. Bounded concurrency (max 2) + drain timeout cleanup
        mockMode = 'hangDrain';
        const ws1 = new WebSocket(`${wsBase}/v1/dictation`, { headers: { authorization: `Bearer ${webguiToken}` } });
        const ws2 = new WebSocket(`${wsBase}/v1/dictation`, { headers: { authorization: `Bearer ${webguiToken}` } });
        const c1 = collectWsJson(ws1);
        const c2 = collectWsJson(ws2);
        await Promise.all([
            new Promise<void>((r) => ws1.once('open', r)),
            new Promise<void>((r) => ws2.once('open', r)),
        ]);
        ws1.send(JSON.stringify({ type: 'start' }));
        ws2.send(JSON.stringify({ type: 'start' }));
        await Promise.all([c1.waitFor((m) => m.type === 'ready'), c2.waitFor((m) => m.type === 'ready')]);
        assert.equal(relay.activeSessionCount, 2);

        // 3rd session refused immediately
        const ws3 = new WebSocket(`${wsBase}/v1/dictation`, { headers: { authorization: `Bearer ${webguiToken}` } });
        const c3 = collectWsJson(ws3);
        await new Promise<void>((r) => ws3.once('open', r));
        ws3.send(JSON.stringify({ type: 'start' }));
        const capErr = await c3.waitFor((m) => m.type === 'error');
        assert.equal(capErr.code, 'DICTATION_CAPACITY_EXCEEDED');
        assert.equal((await c3.waitClose()).code, 4029);

        // ws1 stops on hung provider -> drainTimeoutMs (250ms) fires cleanly; ws2 disconnects -> cancels upstream
        const cancelsBefore = providerCancels;
        ws1.send(JSON.stringify({ type: 'stop' }));
        ws2.terminate();
        const closed1 = await c1.waitFor((m) => m.type === 'closed');
        assert.equal(closed1.reason, 'timeout');
        await Promise.all([c1.waitClose(), c2.waitClose()]);
        assert.equal(relay.activeSessionCount, 0);
        assert.ok(providerCancels > cancelsBefore);
    });

    it('trips the circuit breaker after consecutive provider failures and fails fast without connecting', async () => {
        mockMode = 'failConnect';
        const connectsBefore = providerConnects;

        for (let i = 0; i < 2; i++) {
            const ws = new WebSocket(`${wsBase}/v1/dictation`, {
                headers: { authorization: `Bearer ${webguiToken}` },
            });
            const col = collectWsJson(ws);
            await new Promise<void>((r) => ws.once('open', r));
            ws.send(JSON.stringify({ type: 'start' }));
            const err = await col.waitFor((m) => m.type === 'error');
            assert.equal(err.code, 'PROVIDER_CONNECT_FAILED');
            await col.waitClose();
        }
        assert.equal(providerConnects, connectsBefore + 2);

        // 3rd attempt must fail fast locally with PROVIDER_CIRCUIT_OPEN (0 extra provider connects!)
        const wsOpen = new WebSocket(`${wsBase}/v1/dictation`, {
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        const colOpen = collectWsJson(wsOpen);
        await new Promise<void>((r) => wsOpen.once('open', r));
        wsOpen.send(JSON.stringify({ type: 'start' }));
        const cbErr = await colOpen.waitFor((m) => m.type === 'error');
        assert.equal(cbErr.code, 'PROVIDER_CIRCUIT_OPEN');
        assert.equal((await colOpen.waitClose()).code, 4053);
        assert.equal(providerConnects, connectsBefore + 2, 'Open circuit must NOT call upstream connect');
        assert.equal(relay.activeSessionCount, 0);
    });
});

describe('cleanTranscript (provider-agnostic German/English disfluency cleanup)', () => {
    it('strips German hesitation fillers while preserving colloquial tone, Äs/Ös, and clause commas', () => {
        const input =
            "Ähm, können wir, äh, so 'n Cleanup-Step dahinter machen, der so diese Äs und Ös und diese ganzen Sachen, die so 'n Mensch, äh, macht, irgendwie so 'n bisschen glättet?";
        assert.equal(
            cleanTranscript(input, { mode: 'clean', language: 'auto' }),
            "Können wir so 'n Cleanup-Step dahinter machen, der so diese Äs und Ös und diese ganzen Sachen, die so 'n Mensch macht, irgendwie so 'n bisschen glättet?",
        );

        assert.equal(
            cleanTranscript('Ich dachte, ähm, dass wir das, öhm, sofort testen.', { mode: 'clean', language: 'de' }),
            'Ich dachte, dass wir das sofort testen.',
        );

        assert.equal(
            cleanTranscript("Hallo! Ähm, ja, bau das. Das ist, äh.", { mode: 'clean', language: 'de' }),
            'Hallo! Ja, bau das. Das ist.',
        );
    });

    it('collapses hesitation-bridged repeats without touching intentional emphasis repeats', () => {
        assert.equal(
            cleanTranscript("dass, ähm, dass das jetzt nur 'n Sonderfall is, ne?", { mode: 'clean', language: 'de' }),
            "dass das jetzt nur 'n Sonderfall is, ne?",
        );
        assert.equal(
            cleanTranscript('Mega, mega, mega. Es funktioniert!', { mode: 'clean', language: 'de' }),
            'Mega, mega, mega. Es funktioniert!',
        );
    });

    it('has zero false positives on real German words (um, er, eh, Uhr, ähnlich, Österreich)', () => {
        const realGerman = 'Er geht um acht Uhr in den ähnlich großen Park in Österreich, das ist eh egal.';
        assert.equal(cleanTranscript(realGerman, { mode: 'clean', language: 'auto' }), realGerman);
        assert.equal(cleanTranscript(realGerman, { mode: 'clean', language: 'de' }), realGerman);
    });

    it('gates English "um" strictly to English mode and respects verbatim mode', () => {
        assert.equal(
            cleanTranscript('Um, we should, uh, ship this now.', { mode: 'clean', language: 'en' }),
            'We should ship this now.',
        );
        assert.equal(cleanTranscript('Ähm, genau, äh.', { mode: 'verbatim', language: 'de' }), 'Ähm, genau, äh.');
        assert.equal(cleanTranscript('Ähm.', { mode: 'clean', language: 'de' }), '');
    });
});

describe('OpenAI-compatible batch STT provider (Groq, DeepInfra, OpenAI, Fireworks, Mistral, local)', () => {
    let mockServer: http.Server;
    let mockBaseUrl: string;
    let lastReq: {
        url?: string;
        auth?: string;
        contentType?: string;
        body?: Buffer;
    } | null = null;
    let nextStatus = 200;
    let nextResponseBody = JSON.stringify({ text: 'Hallo von Whisper Batch!' });

    before(async () => {
        mockServer = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (c: Buffer) => chunks.push(c));
            req.on('end', () => {
                lastReq = {
                    url: req.url,
                    auth: req.headers.authorization,
                    contentType: req.headers['content-type'],
                    body: Buffer.concat(chunks),
                };
                res.writeHead(nextStatus, { 'content-type': 'application/json; charset=utf-8' });
                res.end(nextResponseBody);
            });
        });
        await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
        const port = (mockServer.address() as AddressInfo).port;
        mockBaseUrl = `http://127.0.0.1:${port}/v1`;
    });

    after(async () => {
        await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    });

    it('encodes valid 16 kHz mono PCM16 RIFF/WAVE headers', () => {
        const pcm = Buffer.alloc(3200, 0x11);
        const wav = encodePcm16Wav(pcm);
        assert.equal(wav.length, 44 + 3200);
        assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
        assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
        assert.equal(wav.readUInt16LE(20), 1); // PCM
        assert.equal(wav.readUInt16LE(22), 1); // mono
        assert.equal(wav.readUInt32LE(24), 16_000); // 16 kHz
        assert.equal(wav.readUInt16LE(34), 16); // 16-bit
        assert.equal(wav.readUInt32LE(40), 3200);
    });

    it('uploads WAV multipart to /audio/transcriptions with model, language, keyterms prompt, and Bearer auth', async () => {
        nextStatus = 200;
        nextResponseBody = JSON.stringify({ text: 'Hallo von Whisper Batch!' });
        const secretKey = 'gsk_super_secret_test_key';
        const provider = createOpenAiCompatibleSttProvider({
            id: 'groq-test',
            label: 'Groq Test',
            baseUrl: mockBaseUrl,
            model: 'whisper-large-v3-turbo',
            resolveApiKey: () => secretKey,
            keyterms: ['Threema', 'OpenClaw'],
        });

        let readyCount = 0;
        let closedCount = 0;
        const transcripts: string[] = [];
        const session = provider.createSession({
            language: 'de-DE',
            callbacks: {
                onReady: () => readyCount++,
                onPartial: () => undefined,
                onTranscript: (t) => transcripts.push(t),
                onError: (err) => assert.fail(`Unexpected error: ${err.message}`),
                onClose: () => closedCount++,
            },
        });

        await session.connect(AbortSignal.timeout(3_000));
        assert.equal(readyCount, 1);
        session.pushPcm16(Buffer.alloc(3200, 0x22));
        await session.finish(AbortSignal.timeout(3_000));

        assert.equal(lastReq?.url, '/v1/audio/transcriptions');
        assert.equal(lastReq?.auth, `Bearer ${secretKey}`);
        assert.match(lastReq?.contentType ?? '', /^multipart\/form-data;/);
        const bodyStr = lastReq?.body?.toString('latin1') ?? '';
        assert.ok(bodyStr.includes('whisper-large-v3-turbo'));
        assert.ok(bodyStr.includes('RIFF'));
        assert.ok(bodyStr.includes('Threema, OpenClaw'));
        assert.ok(bodyStr.includes('name="language"\r\n\r\nde'));
        assert.deepEqual(transcripts, ['Hallo von Whisper Batch!']);
        assert.equal(closedCount, 1);
    });

    it('fails closed on non-loopback http:// URLs, allows keyless loopback, and never leaks keys on 401', async () => {
        assert.throws(
            () =>
                createOpenAiCompatibleSttProvider({
                    id: 'insecure',
                    baseUrl: 'http://example.com/v1',
                    model: 'whisper-1',
                }),
            /must use https:\/\//,
        );

        const localNoKey = createOpenAiCompatibleSttProvider({
            id: 'local-whisper',
            baseUrl: mockBaseUrl,
            model: 'whisper-large-v3-turbo',
        });
        assert.equal(localNoKey.isConfigured(), true);

        const remoteNoKey = createOpenAiCompatibleSttProvider({
            id: 'groq-nokey',
            preset: 'groq',
        });
        assert.equal(remoteNoKey.isConfigured(), false);

        nextStatus = 401;
        nextResponseBody = JSON.stringify({ error: { message: 'Invalid API key' } });
        const secretKey = 'sk_secret_MUST_NOT_LEAK_999';
        const provider = createOpenAiCompatibleSttProvider({
            id: 'hostile-401',
            label: 'Hostile STT',
            baseUrl: mockBaseUrl,
            model: 'whisper-1',
            resolveApiKey: () => secretKey,
        });
        let capturedErr: Error | null = null;
        const session = provider.createSession({
            callbacks: {
                onReady: () => undefined,
                onPartial: () => undefined,
                onTranscript: () => assert.fail('Should not emit transcript on 401'),
                onError: (err) => {
                    capturedErr = err;
                },
                onClose: () => undefined,
            },
        });
        await session.connect(AbortSignal.timeout(3_000));
        session.pushPcm16(Buffer.alloc(3200));
        await session.finish(AbortSignal.timeout(3_000));

        assert.ok(capturedErr !== null);
        assert.match((capturedErr as Error).message, /HTTP 401/);
        assert.ok(!(capturedErr as Error).message.includes(secretKey));
    });

    it('registers built-in presets (groq, deepinfra, openai, fireworks, mistral) and custom entries via SttRegistry', () => {
        assert.equal(Object.keys(OPENAI_COMPAT_STT_PRESETS).length, 5);
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-oai-stt-'));
        try {
            const keyFile = path.join(tmpDir, 'groq.key');
            fs.writeFileSync(keyFile, 'gsk_test_1234', { mode: 0o600 });
            fs.chmodSync(keyFile, 0o600);

            const registry = new SttRegistry({
                config: {
                    enabled: true,
                    defaultProvider: 'groq',
                    providers: {
                        openaiCompatible: [
                            { id: 'groq', preset: 'groq', apiKeyFile: keyFile },
                            { id: 'local-whisper', label: 'Local Whisper', baseUrl: mockBaseUrl, model: 'whisper-1' },
                        ],
                    },
                },
            });
            const status = registry.getStatus();
            assert.equal(status.enabled, true);
            assert.equal(status.defaultProvider, 'groq');
            assert.equal(status.providers.length, 2);
            assert.equal(status.providers[0]?.id, 'groq');
            assert.equal(status.providers[0]?.model, 'whisper-large-v3-turbo');
            assert.equal(status.providers[0]?.mode, 'batch');
            assert.equal(status.providers[0]?.available, true);
            assert.equal(status.providers[1]?.id, 'local-whisper');
            assert.equal(status.providers[1]?.available, true);
        } finally {
            fs.rmSync(tmpDir, { recursive: true });
        }
    });
});

describe('In-app STT provider setup (write-only 0600 + hot-reload) & extended ui-prefs sync', () => {
    it('configures & removes STT providers via API without leaking secrets and syncs user prefs', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-stt-ui-cfg-'));
        const configPath = path.join(tmpDir, 'alex.json');
        fs.writeFileSync(configPath, JSON.stringify({ profile: 'alex', host: '127.0.0.1', port: 0 }, null, 2), {
            mode: 0o600,
        });

        const token = 'stt-manage-webgui-token-123456';
        const meta = new CoreMetaStore(':memory:');
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [{ id: 'gui', scope: 'webgui', tokenSha256Hex: sha256Hex(token) }],
        });
        const registry = new SttRegistry();
        const configStore = new DictationConfigStore({ configPath, registry });
        const dictation = new DictationRelay({ registry });
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime: createMinimalRuntime(),
            dictation,
            dictationConfigStore: configStore,
        });

        try {
            const addr = await server.start();
            const baseUrl = `http://127.0.0.1:${addr.port}`;
            const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

            // 1. Initial status exposes full catalog + manageable: true
            const initRes = await fetch(`${baseUrl}/v1/dictation/status`, { headers });
            assert.equal(initRes.status, 200);
            const initData = (await initRes.json()) as {
                enabled: boolean;
                manageable: boolean;
                catalog: Array<{ id: string; configured: boolean }>;
            };
            assert.equal(initData.enabled, false);
            assert.equal(initData.manageable, true);
            assert.ok(initData.catalog.some((c) => c.id === 'groq' && !c.configured));
            assert.ok(initData.catalog.some((c) => c.id === 'local-whisper' && !c.configured));

            // 2. Rejects remote HTTPS provider without API key
            const noKeyRes = await fetch(`${baseUrl}/v1/dictation/providers/groq`, {
                method: 'PUT',
                headers,
                body: JSON.stringify({ model: 'whisper-large-v3-turbo' }),
            });
            assert.equal(noKeyRes.status, 400);

            // 3. Rejects non-loopback http:// endpoint
            const badUrlRes = await fetch(`${baseUrl}/v1/dictation/providers/local-whisper`, {
                method: 'PUT',
                headers,
                body: JSON.stringify({ baseUrl: 'http://192.168.1.50:8000/v1', model: 'whisper-1' }),
            });
            assert.equal(badUrlRes.status, 400);

            // 4. Configures Groq with write-only 0600 key file & hot-reloads without restart
            const secretKey = 'gsk_super_secret_never_echo_me_999';
            const addGroqRes = await fetch(`${baseUrl}/v1/dictation/providers/groq`, {
                method: 'PUT',
                headers,
                body: JSON.stringify({ apiKey: secretKey, model: 'whisper-large-v3-turbo' }),
            });
            assert.equal(addGroqRes.status, 200);
            const addGroqText = await addGroqRes.text();
            assert.ok(!addGroqText.includes(secretKey), 'API key must never be echoed in HTTP response');
            const addGroqData = JSON.parse(addGroqText) as {
                enabled: boolean;
                providers: Array<{ id: string; available: boolean }>;
            };
            assert.equal(addGroqData.enabled, true);
            assert.equal(addGroqData.providers.length, 1);
            assert.equal(addGroqData.providers[0]?.id, 'groq');
            assert.equal(addGroqData.providers[0]?.available, true);

            const keyPath = path.join(tmpDir, 'stt-groq.key');
            assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
            assert.equal(fs.readFileSync(keyPath, 'utf8').trim(), secretKey);

            // Verify secret never appears in event_log
            const events = meta.getEventsAfter(0, 100);
            assert.ok(!JSON.stringify(events).includes(secretKey), 'API key must never appear in event_log');

            // 5. Keyless loopback HTTP local-whisper works
            const addLocalRes = await fetch(`${baseUrl}/v1/dictation/providers/local-whisper`, {
                method: 'PUT',
                headers,
                body: JSON.stringify({ baseUrl: 'http://127.0.0.1:8000/v1', model: 'whisper-1' }),
            });
            assert.equal(addLocalRes.status, 200);

            // 6. Extended /v1/ui-prefs syncs dictation & input user preferences across devices
            const patchRes = await fetch(`${baseUrl}/v1/ui-prefs`, {
                method: 'PATCH',
                headers,
                body: JSON.stringify({
                    dictationProvider: 'groq',
                    dictationLanguage: 'de',
                    dictationCleanup: 'verbatim',
                    linkPreviewEnabled: false,
                    wordPredictEnabled: false,
                    wordPredictSensitivity: 'conservative',
                    wordPredictReplyBackend: 'local',
                }),
            });
            assert.equal(patchRes.status, 200);
            const prefs = (await patchRes.json()) as Record<string, unknown>;
            assert.equal(prefs.dictationProvider, 'groq');
            assert.equal(prefs.dictationLanguage, 'de');
            assert.equal(prefs.dictationCleanup, 'verbatim');
            assert.equal(prefs.linkPreviewEnabled, false);
            assert.equal(prefs.wordPredictEnabled, false);
            assert.equal(prefs.wordPredictSensitivity, 'conservative');
            assert.equal(prefs.wordPredictReplyBackend, 'local');

            // 7. Removing Groq leaves local-whisper intact & resolveProvider('groq') falls back safely (no crash/dangling)
            const delRes = await fetch(`${baseUrl}/v1/dictation/providers/groq`, {
                method: 'DELETE',
                headers,
            });
            assert.equal(delRes.status, 200);
            assert.equal(fs.existsSync(keyPath), false);
            const fallback = registry.resolveProvider('groq');
            assert.equal(fallback?.provider.id, 'local-whisper');
        } finally {
            await server.close();
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
