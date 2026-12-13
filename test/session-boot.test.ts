import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AuthEngine } from '../src/auth.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import type { ThreemaRuntime } from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

import {
    BACKOFF_BASE_MS,
    BACKOFF_CAP_MS,
    classifyLoginResponse,
    classifySessionResponse,
    computeRetryDelayMs,
    createSessionBootController,
    probeSessionOnce,
    submitLoginToken,
    // @ts-expect-error Pure browser ES module imported directly for deterministic Node unit testing
} from '../web/session-boot.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

interface MinimalBrowser {
    newPage(options?: { viewport?: { width: number; height: number } }): Promise<MinimalPage>;
    close(): Promise<void>;
}

interface MinimalPage {
    addInitScript(fn: () => void): Promise<void>;
    goto(url: string, options?: { waitUntil?: string }): Promise<unknown>;
    reload(options?: { waitUntil?: string }): Promise<unknown>;
    waitForSelector(selector: string, options?: { state?: string; timeout?: number }): Promise<unknown>;
    fill(selector: string, value: string): Promise<void>;
    click(selector: string): Promise<void>;
    textContent(selector: string): Promise<string | null>;
    isHidden(selector: string): Promise<boolean>;
    evaluate<R, A = undefined>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R>;
    close(): Promise<void>;
}

interface MinimalChromium {
    launch(options?: { headless?: boolean; executablePath?: string }): Promise<MinimalBrowser>;
}

function loadChromium(): MinimalChromium {
    const pwPath =
        process.env.PLAYWRIGHT_CORE ||
        path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
    const mod = require(pwPath) as { chromium: MinimalChromium };
    return mod.chromium;
}

function createStubRuntime(): ThreemaRuntime {
    return {
        getStatus: () => ({
            state: 'ready',
            connected: true,
            ready: true,
            pinsLoaded: true,
            pinCount: 1,
            identity: 'ALEX0001',
        }),
        listConversations: async () => [],
        getConversation: async () => null,
        getMessages: async () => [],
        sendTextMessage: async () => ({ threemaMsgId: '1' }),
        sendFileMessage: async () => ({ threemaMsgId: '2' }),
        markRead: async () => undefined,
        getMedia: async () => null,
        onEvent: () => () => undefined,
        close: async () => undefined,
    };
}

function makeResponse(status: number, body: string, contentType = 'application/json; charset=utf-8'): Response {
    return new Response(body, {
        status,
        headers: { 'content-type': contentType },
    });
}

describe('session-boot classification and backoff (classification invariants)', () => {
    it('classifies HTTP responses fail-closed and never maps transient/hostile outcomes to unauthenticated', () => {
        assert.deepEqual(
            classifySessionResponse({ status: 200 }, { authenticated: true, displayName: 'Alex', profile: 'alex', scope: 'webgui' }),
            { kind: 'authenticated', displayName: 'Alex', profile: 'alex', scope: 'webgui' },
        );

        assert.deepEqual(classifySessionResponse({ status: 401 }, { authenticated: false }), {
            kind: 'unauthenticated',
        });

        for (const status of [500, 502, 503, 504, 429, 408, 0]) {
            const res = classifySessionResponse({ status }, null);
            assert.equal(res.kind, 'transient', `status ${status} must be transient`);
        }

        // Hostile 200 HTML / captive portal / malformed JSON must fail-closed AND stay transient
        assert.equal(classifySessionResponse({ status: 200 }, null).kind, 'transient');
        assert.equal(classifySessionResponse({ status: 200 }, { authenticated: false }).kind, 'transient');
        assert.equal(classifySessionResponse({ status: 200 }, { ok: true }).kind, 'transient');

        // Hostile non-JSON 401 proxy page must not falsely wipe session
        assert.equal(classifySessionResponse({ status: 401 }, null).kind, 'transient');
        assert.equal(classifySessionResponse({ status: 401 }, { authenticated: true }).kind, 'transient');
    });

    it('keeps exponential backoff with jitter strictly inside [BACKOFF_BASE_MS, BACKOFF_CAP_MS]', () => {
        for (let attempt = 0; attempt <= 25; attempt++) {
            for (const u of [0, 0.25, 0.5, 0.75, 1]) {
                const delay = computeRetryDelayMs(attempt, { random: () => u });
                assert.ok(delay >= BACKOFF_BASE_MS, `attempt=${attempt} u=${u} delay=${delay} < base`);
                assert.ok(delay <= BACKOFF_CAP_MS, `attempt=${attempt} u=${u} delay=${delay} > cap`);
            }
        }
        assert.equal(computeRetryDelayMs(0, { random: () => 0.5 }), 500);
        assert.equal(computeRetryDelayMs(1, { random: () => 0.5 }), 1000);
        assert.equal(computeRetryDelayMs(2, { random: () => 0.5 }), 2000);
        assert.equal(computeRetryDelayMs(10, { random: () => 0.5 }), BACKOFF_CAP_MS);
    });

    it('distinguishes 401 invalid token from 5xx/network/timeout on POST /auth/login', async () => {
        assert.equal(
            classifyLoginResponse({ status: 200 }, { authenticated: true, displayName: 'Alex' }).kind,
            'authenticated',
        );
        assert.equal(
            classifyLoginResponse({ status: 401 }, { error: { code: 'INVALID_WEBGUI_TOKEN' } }).kind,
            'invalid_token',
        );
        assert.equal(classifyLoginResponse({ status: 502 }, null).kind, 'transient');

        const netErr = await submitLoginToken('tok', {
            fetchImpl: async () => {
                throw new TypeError('Failed to fetch');
            },
        });
        assert.equal(netErr.kind, 'transient');
        assert.equal(netErr.reason, 'network_error');

        const timedOut = await submitLoginToken('tok', {
            timeoutMs: 25,
            fetchImpl: (_url: string, init?: RequestInit) =>
                new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => {
                        const err = new Error('Aborted');
                        err.name = 'AbortError';
                        reject(err);
                    });
                }),
        });
        assert.equal(timedOut.kind, 'transient');
        assert.equal(timedOut.reason, 'timeout');
    });
});

describe('probeSessionOnce hostile network harness', () => {
    it('aborts hung sockets after explicit timeout and classifies as transient timeout', async () => {
        const res = await probeSessionOnce({
            timeoutMs: 30,
            fetchImpl: (_url: string, init?: RequestInit) =>
                new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => {
                        const err = new Error('Aborted');
                        err.name = 'AbortError';
                        reject(err);
                    });
                }),
        });
        assert.deepEqual(res, { kind: 'transient', reason: 'timeout', status: 0 });
    });

    it('treats 200 text/html captive portals and TypeError network drops as transient', async () => {
        const htmlRes = await probeSessionOnce({
            fetchImpl: async () => makeResponse(200, '<html><body>502 Captive Portal</body></html>', 'text/html'),
        });
        assert.equal(htmlRes.kind, 'transient');
        assert.equal(htmlRes.reason, 'unexpected_200_payload');

        const offlineRes = await probeSessionOnce({
            fetchImpl: async () => {
                throw new TypeError('Failed to fetch');
            },
        });
        assert.deepEqual(offlineRes, { kind: 'transient', reason: 'network_error', status: 0 });
    });
});

describe('createSessionBootController state machine (state-machine invariants)', () => {
    it('enters app without showing reconnect card on fast 200 boot', async () => {
        const snapshots: Array<{ view: string; phase: string }> = [];
        let authedName: string | null = null;
        let unauthCalls = 0;

        const ctrl = createSessionBootController({
            revealDelayMs: 200,
            fetchImpl: async () => makeResponse(200, JSON.stringify({ authenticated: true, displayName: 'Alex' })),
            onAuthenticated: (r: { displayName: string }) => {
                authedName = r.displayName;
            },
            onUnauthenticated: () => {
                unauthCalls += 1;
            },
            onBootViewChange: (s: { view: string; phase: string }) => {
                snapshots.push({ view: s.view, phase: s.phase });
            },
        });

        ctrl.start();
        await new Promise((r) => setTimeout(r, 40));

        assert.equal(authedName, 'Alex');
        assert.equal(unauthCalls, 0);
        assert.equal(
            snapshots.some((s) => s.view === 'reconnect_card'),
            false,
            'fast boot should never flicker reconnect card',
        );
        ctrl.destroy();
    });

    it('survives 502 -> 503 -> 200 restart window without ever invoking onUnauthenticated', async () => {
        let calls = 0;
        let authed = false;
        let unauthCalls = 0;
        let sawReconnectCard = false;

        const ctrl = createSessionBootController({
            revealDelayMs: 50,
            backoffBaseMs: 20,
            backoffCapMs: 60,
            randomImpl: () => 0.5,
            fetchImpl: async () => {
                calls += 1;
                if (calls === 1) return makeResponse(502, 'Bad Gateway', 'text/plain');
                if (calls === 2) return makeResponse(503, 'Service Unavailable', 'text/plain');
                return makeResponse(200, JSON.stringify({ authenticated: true, displayName: 'Alex' }));
            },
            onAuthenticated: () => {
                authed = true;
            },
            onUnauthenticated: () => {
                unauthCalls += 1;
            },
            onBootViewChange: (s: { view: string }) => {
                if (s.view === 'reconnect_card') sawReconnectCard = true;
            },
        });

        ctrl.start();
        await new Promise((r) => setTimeout(r, 250));

        assert.equal(calls, 3);
        assert.equal(sawReconnectCard, true);
        assert.equal(authed, true);
        assert.equal(unauthCalls, 0);
        ctrl.destroy();
    });

    it('transitions immediately to login on genuine 401 JSON', async () => {
        let unauthInfo: { manualEscape: boolean } | null = null;
        let calls = 0;

        const ctrl = createSessionBootController({
            fetchImpl: async () => {
                calls += 1;
                return makeResponse(401, JSON.stringify({ authenticated: false }));
            },
            onAuthenticated: () => {
                assert.fail('must never authenticate on 401');
            },
            onUnauthenticated: (info: { manualEscape: boolean }) => {
                unauthInfo = info;
            },
        });

        ctrl.start();
        await new Promise((r) => setTimeout(r, 40));

        assert.equal(calls, 1);
        assert.deepEqual(unauthInfo, { manualEscape: false });
        assert.equal(ctrl.getState().phase, 'unauthenticated');
        ctrl.destroy();
    });

    it('fences stale in-flight probes after breakglass escapeToLogin or markAuthenticated', async () => {
        const resolvers: Array<(res: Response) => void> = [];
        let authedCalls = 0;
        let unauthCalls = 0;

        const ctrl = createSessionBootController({
            revealDelayMs: 10,
            fetchImpl: () =>
                new Promise<Response>((resolve) => {
                    resolvers.push(resolve);
                }),
            onAuthenticated: () => {
                authedCalls += 1;
            },
            onUnauthenticated: () => {
                unauthCalls += 1;
            },
        });

        ctrl.start();
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(ctrl.getState().view, 'reconnect_card');

        // User explicitly clicks breakglass escape while initial probe is still pending
        ctrl.escapeToLogin();
        assert.equal(unauthCalls, 1);
        assert.equal(ctrl.getState().phase, 'unauthenticated');

        // Even if the stale probe somehow resolves with 200 later, epoch fence discards it
        resolvers[0]?.(makeResponse(200, JSON.stringify({ authenticated: true, displayName: 'Stale' })));
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(authedCalls, 0);
        assert.equal(ctrl.getState().phase, 'unauthenticated');
        ctrl.destroy();
    });

    it('aborts hung probe on retryNow({ abortInFlight: true }) and recovers immediately', async () => {
        let calls = 0;
        let authed = false;

        const ctrl = createSessionBootController({
            revealDelayMs: 10,
            probeTimeoutMs: 5000,
            fetchImpl: (_url: string, init?: RequestInit) => {
                calls += 1;
                if (calls === 1) {
                    return new Promise<Response>((_resolve, reject) => {
                        init?.signal?.addEventListener('abort', () => {
                            const err = new Error('Aborted');
                            err.name = 'AbortError';
                            reject(err);
                        });
                    });
                }
                return Promise.resolve(makeResponse(200, JSON.stringify({ authenticated: true, displayName: 'Alex' })));
            },
            onAuthenticated: () => {
                authed = true;
            },
            onUnauthenticated: () => {
                assert.fail('must not show login during retryNow recovery');
            },
        });

        ctrl.start();
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(ctrl.getState().inFlight, true);

        ctrl.retryNow({ resetBackoff: true, abortInFlight: true });
        await new Promise((r) => setTimeout(r, 40));

        assert.equal(calls, 2);
        assert.equal(authed, true);
        ctrl.destroy();
    });
});

describe('Real-DOM Playwright fault-proxy recovery', () => {
    it('keeps session cookie and auto-recovers in Chromium across 502 daemon restart without showing login', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-boot-e2e-'));
        const meta = new CoreMetaStore(path.join(tmpDir, 'core-meta.sqlite'));
        const webguiToken = 'test-webgui-token-boot-recovery-123456';
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [{ id: 'alex-webgui', scope: 'webgui', tokenSha256Hex: sha256Hex(webguiToken) }],
        });

        const backend = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            displayName: 'Alex',
            webDir: path.join(repoRoot, 'web'),
            auth,
            meta,
            runtime: createStubRuntime(),
        });

        const backendAddr = await backend.start();

        // Hostile reverse proxy simulating Tailscale Serve returning 502 while daemon restarts
        let failSessionCount = 0;
        let failLogin502 = false;
        const proxy = http.createServer((req, res) => {
            const urlPath = (req.url ?? '/').split('?')[0];
            if (urlPath === '/auth/session' && failSessionCount > 0) {
                failSessionCount -= 1;
                res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('502 Bad Gateway (simulated daemon restart)');
                return;
            }
            if (urlPath === '/auth/login' && failLogin502) {
                res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('502 Bad Gateway');
                return;
            }
            const upstreamReq = http.request(
                {
                    hostname: backendAddr.host,
                    port: backendAddr.port,
                    path: req.url,
                    method: req.method,
                    headers: req.headers,
                },
                (upstreamRes) => {
                    res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
                    upstreamRes.pipe(res);
                },
            );
            upstreamReq.on('error', () => {
                if (!res.headersSent) {
                    res.writeHead(502, { 'content-type': 'text/plain' });
                }
                res.end('upstream error');
            });
            req.pipe(upstreamReq);
        });

        await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
        const proxyAddr = proxy.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${proxyAddr.port}`;

        const chromium = loadChromium();
        const browser = await chromium.launch({ headless: true });

        try {
            const page = await browser.newPage({ viewport: { width: 412, height: 915 } });

            // 1. First visit without cookie -> genuine 401 -> login screen
            await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#login-view:not([hidden])', { timeout: 5000 });

            // Verify login distinguishes 502 from invalid token
            failLogin502 = true;
            await page.fill('#token-input', webguiToken);
            await page.click('#login-submit');
            await page.waitForSelector('#login-error:not([hidden])', { timeout: 5000 });
            const err502 = await page.textContent('#login-error');
            assert.match(err502 ?? '', /nicht erreichbar/i);
            failLogin502 = false;

            // 2. Real login establishes HttpOnly persistent session cookie
            await page.click('#login-submit');
            await page.waitForSelector('#app-view:not([hidden])', { timeout: 5000 });
            assert.equal(await page.textContent('#header-display-name'), 'Alex');

            // 3. Inject observer before reload to prove #login-view NEVER flashes during 502 outage
            await page.addInitScript(() => {
                const win = window as unknown as { __sawLoginVisible?: boolean; __sawBootVisible?: boolean };
                win.__sawLoginVisible = false;
                win.__sawBootVisible = false;
                const check = () => {
                    const login = document.getElementById('login-view');
                    const boot = document.getElementById('boot-view');
                    if (login && !login.hidden) win.__sawLoginVisible = true;
                    if (boot && !boot.hidden) win.__sawBootVisible = true;
                };
                const obs = new MutationObserver(check);
                document.addEventListener('DOMContentLoaded', () => {
                    check();
                    obs.observe(document.body, { attributes: true, subtree: true, attributeFilter: ['hidden'] });
                });
            });

            // Simulate 2 consecutive 502s during daemon restart, then recovery
            failSessionCount = 2;
            await page.reload({ waitUntil: 'domcontentloaded' });

            // Must show #boot-view during 502 and then automatically enter #app-view
            await page.waitForSelector('#app-view:not([hidden])', { timeout: 10000 });
            assert.equal(await page.textContent('#header-display-name'), 'Alex');

            const flags = await page.evaluate(() => {
                const win = window as unknown as { __sawLoginVisible?: boolean; __sawBootVisible?: boolean };
                return {
                    sawLoginVisible: Boolean(win.__sawLoginVisible),
                    sawBootVisible: Boolean(win.__sawBootVisible),
                    loginHidden: Boolean(document.getElementById('login-view')?.hidden),
                    bootHidden: Boolean(document.getElementById('boot-view')?.hidden),
                };
            });
            assert.equal(flags.sawBootVisible, true, 'expected reconnect card during 502 outage');
            assert.equal(flags.sawLoginVisible, false, 'login screen must NEVER appear during 502 outage');
            assert.equal(flags.loginHidden, true);
            assert.equal(flags.bootHidden, true);

            // 4. Breakglass test: continuous 502s + user clicks "Mit anderem Token anmelden"
            failSessionCount = 50;
            await page.reload({ waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#boot-view:not([hidden])', { timeout: 5000 });
            assert.equal(await page.isHidden('#login-view'), true);
            await page.click('#boot-login-btn');
            await page.waitForSelector('#login-view:not([hidden])', { timeout: 5000 });
            assert.equal(await page.isHidden('#boot-view'), true);

            await page.close();
        } finally {
            await browser.close();
            await new Promise<void>((resolve) => proxy.close(() => resolve()));
            await backend.close();
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('falls back to cached PWA shell in sw.js on HTTP 502/503 gateway errors (never bypassing /auth or /v1)', async () => {
        const swSource = fs.readFileSync(path.join(repoRoot, 'web', 'sw.js'), 'utf8');
        const listeners: Record<string, (ev: unknown) => void> = {};
        const cacheStore = new Map<string, Response>([
            ['/', makeResponse(200, '<!doctype html><section id="boot-view"></section>', 'text/html; charset=utf-8')],
        ]);
        const mockCache = {
            match: async (req: Request | string) => {
                const key = typeof req === 'string' ? req : new URL(req.url).pathname;
                return cacheStore.get(key) ?? undefined;
            },
            put: async () => undefined,
        };
        const sandboxSelf = {
            location: { origin: 'https://threema.example.com:18820' },
            addEventListener: (type: string, fn: (ev: unknown) => void) => {
                listeners[type] = fn;
            },
            skipWaiting: async () => undefined,
            clients: { claim: async () => undefined },
        };
        const mockCaches = {
            open: async () => mockCache,
            keys: async () => [],
            delete: async () => true,
        };
        const mockFetch = async () => makeResponse(502, '502 Bad Gateway', 'text/plain');

        const evalSw = new Function('self', 'caches', 'fetch', 'Response', swSource);
        evalSw(sandboxSelf, mockCaches, mockFetch, Response);
        const onFetch = listeners.fetch;
        assert.ok(onFetch, 'SW must register fetch listener');

        // 1. Top-level navigation during 502 -> serves cached shell so session-boot.js can recover
        let navPromise: Promise<Response> | null = null;
        onFetch({
            request: {
                method: 'GET',
                mode: 'navigate',
                url: 'https://threema.example.com:18820/',
            },
            respondWith: (p: Promise<Response>) => {
                navPromise = p;
            },
            waitUntil: () => undefined,
        });
        assert.ok(navPromise, 'SW must intercept shell navigation');
        const navRes = await (navPromise as Promise<Response>);
        assert.equal(navRes.status, 200);
        assert.match(await navRes.text(), /boot-view/);

        // 2. /auth/session and /v1/* are NEVER intercepted by SW
        let interceptedAuth = false;
        onFetch({
            request: {
                method: 'GET',
                mode: 'cors',
                url: 'https://threema.example.com:18820/auth/session',
            },
            respondWith: () => {
                interceptedAuth = true;
            },
            waitUntil: () => undefined,
        });
        assert.equal(interceptedAuth, false, 'SW must never intercept /auth/session');
    });
});
