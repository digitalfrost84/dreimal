#!/usr/bin/env node
/**
 * Repeatable end-to-end performance benchmark for Dreimal (Backend + SQLite + Real Chromium DOM).
 * Measures p50/p95/p99 latency, wire bytes (cold & revalidate), HTTP fan-out, and DOM churn.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { AuthEngine } from '../src/auth.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import { ThreemaCoreServer } from '../src/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const pwPath =
    process.env.PLAYWRIGHT_CORE ||
    path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
const { chromium } = require(pwPath);

function stats(arr) {
    const s = [...arr].sort((a, b) => a - b);
    const p = (q) => s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))];
    const avg = s.reduce((a, b) => a + b, 0) / s.length;
    return {
        p50: +p(0.5).toFixed(2),
        p95: +p(0.95).toFixed(2),
        p99: +p(0.99).toFixed(2),
        avg: +avg.toFixed(2),
    };
}

function buildRealisticFixtures(convCount = 171, msgsPerChat = 120) {
    const baseTime = Date.now();
    const conversations = [];
    const messagesByChat = new Map();
    const fakeAvatar = Buffer.alloc(48 * 1024, 0xab); // 48 KiB realistic JPEG avatar

    for (let i = 0; i < convCount; i++) {
        const idHex = String(i + 10000000).slice(0, 8);
        const chatId = `contact:${idHex}`;
        const hasAvatar = i < 12;
        conversations.push({
            chatId,
            type: i % 9 === 0 ? 'group' : 'contact',
            identity: idHex,
            displayName: i % 5 === 0 ? `Kontakt ${i} 🚀` : `Kontakt Nummer ${i}`,
            initials: `K${i % 10}`,
            color: '#2E7D32',
            hasAvatar,
            verificationLevel: i % 3 === 0 ? 'high' : 'medium',
            unreadCount: i < 3 ? i + 1 : 0,
            totalMessageCount: msgsPerChat,
            pinned: i < 2,
            archived: false,
            isTyping: false,
            lastMessagePreview:
                i % 4 === 0
                    ? `Schau dir mal das Update an 👍 https://example.org/item/${i}`
                    : `Letzte Nachricht in Chat ${i} mit etwas realistischem Beispieltext`,
            lastMessageDirection: i % 2 === 0 ? 'inbound' : 'outbound',
            lastMessageStatus: 'read',
            lastActivityAt: new Date(baseTime - i * 900_000).toISOString(),
        });
    }

    for (let c = 0; c < 6; c++) {
        const chatId = conversations[c].chatId;
        const msgs = [];
        for (let m = 0; m < msgsPerChat; m++) {
            const ts = new Date(baseTime - (msgsPerChat - m) * 180_000).toISOString();
            const isOut = m % 2 === 1;
            msgs.push({
                id: String(100000 + c * 1000 + m),
                chatId,
                ordinal: m + 1,
                kind: 'regular',
                direction: isOut ? 'outbound' : 'inbound',
                sender: {
                    type: isOut ? 'self' : 'contact',
                    identity: isOut ? 'ALEX0001' : conversations[c].identity,
                    name: isOut ? 'Alex' : conversations[c].displayName,
                },
                text:
                    m % 11 === 0
                        ? '🎉🔥'
                        : m % 7 === 0
                          ? `Hier ist ein Link https://example.org/post/${m} mit etwas Text dazu 🙂`
                          : `Nachricht #${m} in diesem Chat — ganz normaler deutscher Text ohne besondere Extras.`,
                status: {
                    createdAt: ts,
                    ...(isOut ? { sentAt: ts, deliveredAt: ts, readAt: ts } : { receivedAt: ts }),
                },
            });
        }
        messagesByChat.set(chatId, msgs);
    }

    return { conversations, messagesByChat, fakeAvatar };
}

async function runBenchmark() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-perf-'));
    const dbPath = path.join(tmpDir, 'core-meta.sqlite');
    const meta = new CoreMetaStore(dbPath);
    const webguiToken = 'perf-bench-webgui-token-0123456789';

    // 1. SQLite CoreMetaStore benchmark (on real WAL disk file)
    const { sid } = meta.createWebSession('webgui', 30 * 86400_000, 32);

    let t0 = performance.now();
    for (let i = 0; i < 2000; i++) {
        meta.lookupWebSession(sid, 30 * 86400_000);
    }
    const sqliteLookup2000Ms = +(performance.now() - t0).toFixed(2);

    t0 = performance.now();
    for (let i = 0; i < 200; i++) {
        meta.appendEvent({
            type: 'message.status',
            chatId: 'contact:10000000',
            dedupeKey: `bench-ev:${i}`,
            payload: { i, status: 'delivered' },
        });
    }
    const sqliteAppend200Ms = +(performance.now() - t0).toFixed(2);

    t0 = performance.now();
    for (let i = 0; i < 60; i++) {
        const k = `bench-idem-${i}`;
        meta.reserveSend(k, 'contact:10000000', `hash-${i}`);
        meta.markSendAckedAndAppendEvent(k, `msg-${i}`, {
            type: 'message.sent',
            chatId: 'contact:10000000',
            dedupeKey: `sent:${k}`,
            payload: { i },
        });
    }
    const sqliteSend60Ms = +(performance.now() - t0).toFixed(2);

    // 2. Start real ThreemaCoreServer with realistic 171-chat runtime
    const { conversations, messagesByChat, fakeAvatar } = buildRealisticFixtures(171, 120);
    const listeners = new Set();
    let runtimeConvCalls = 0;
    let runtimeMsgCalls = 0;

    const runtime = {
        getStatus: () => ({
            state: 'ready',
            connected: true,
            ready: true,
            pinsLoaded: true,
            pinCount: 4,
            identity: 'ALEX0001',
        }),
        listConversations: async () => {
            runtimeConvCalls++;
            return conversations;
        },
        getConversation: async (chatId) => conversations.find((c) => c.chatId === chatId) ?? null,
        getMessages: async (chatId, opts) => {
            runtimeMsgCalls++;
            const list = messagesByChat.get(chatId) ?? [];
            return list.slice(-opts.limit);
        },
        sendTextMessage: async () => ({ threemaMsgId: `m-${Date.now()}` }),
        sendFileMessage: async () => ({ threemaMsgId: `f-${Date.now()}` }),
        markRead: async () => undefined,
        getMedia: async () => null,
        getAvatar: async (chatId) => {
            const c = conversations.find((x) => x.chatId === chatId);
            if (!c?.hasAvatar) return null;
            return { bytes: fakeAvatar, mediaType: 'image/jpeg' };
        },
        onEvent: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
        close: async () => undefined,
    };

    const emitRuntime = (ev) => {
        for (const fn of listeners) fn(ev);
    };

    const auth = new AuthEngine({
        profile: 'alex',
        profileKind: 'personal',
        tokens: [{ id: 'webgui', scope: 'webgui', tokenSha256Hex: sha256Hex(webguiToken) }],
    });

    const server = new ThreemaCoreServer({
        host: '127.0.0.1',
        port: 0,
        auth,
        meta,
        runtime,
        webDir: path.join(repoRoot, 'web'),
        displayName: 'Alex',
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    const addr = await server.start();
    const base = `http://${addr.host}:${addr.port}`;

    // Raw HTTP helper using node:http so we inspect EXACT wire bytes (compressed!) without auto-decompression
    const httpMod = await import('node:http');
    const rawHttpGet = (reqPath, headers = {}) =>
        new Promise((resolve, reject) => {
            const req = httpMod.request(
                { host: addr.host, port: addr.port, path: reqPath, method: 'GET', headers },
                (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => {
                        const buf = Buffer.concat(chunks);
                        resolve({
                            status: res.statusCode,
                            headers: res.headers,
                            wireBytes: buf.length,
                        });
                    });
                },
            );
            req.on('error', reject);
            req.end();
        });

    try {
        // 2a. Static asset wire bytes & ETag 304 check
        const shellAssets = [
            '/',
            '/tokens.css?v=8',
            '/app.css?v=10',
            '/app.js?v=10',
            '/emoji-render.js?v=10',
            '/emojis.js?v=8',
            '/dictation.js?v=8',
            '/theme-init.js?v=8',
        ];
        // Discover actual versioned URLs from /
        const indexResp = await fetch(base + '/');
        const indexHtml = await indexResp.text();
        const assetPaths = ['/'];
        for (const m of indexHtml.matchAll(/(?:href|src)="(\/(?:tokens|app|theme-init)[^"]+|\/app\.js[^"]*)"/g)) {
            if (!assetPaths.includes(m[1])) assetPaths.push(m[1]);
        }
        assetPaths.push('/emojis.js', '/dictation.js', '/emoji-render.js');

        let staticColdWireBytes = 0;
        let staticRevalWireBytes = 0;
        let static304Count = 0;
        const staticTimes = [];

        for (const p of assetPaths) {
            const first = await rawHttpGet(p, { 'accept-encoding': 'br, gzip' });
            staticColdWireBytes += first.wireBytes;
            const etag = first.headers.etag;
            const reval = await rawHttpGet(p, {
                'accept-encoding': 'br, gzip',
                ...(etag ? { 'if-none-match': etag } : {}),
            });
            staticRevalWireBytes += reval.wireBytes;
            if (reval.status === 304) static304Count++;
        }

        for (let r = 0; r < 25; r++) {
            const s0 = performance.now();
            await Promise.all(assetPaths.map((p) => rawHttpGet(p, { 'accept-encoding': 'br, gzip' })));
            staticTimes.push(performance.now() - s0);
        }

        // 2b. API JSON wire bytes & latency (using cookie auth like real browser)
        const loginRes = await fetch(base + '/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: webguiToken }),
        });
        const cookiePair = (loginRes.headers.get('set-cookie') || '').split(';')[0];

        const convWire = await rawHttpGet('/v1/conversations', {
            cookie: cookiePair,
            'accept-encoding': 'br, gzip',
        });
        const msgWire = await rawHttpGet(
            `/v1/conversations/${encodeURIComponent(conversations[0].chatId)}/messages?limit=120`,
            { cookie: cookiePair, 'accept-encoding': 'br, gzip' },
        );
        const avFirst = await rawHttpGet(
            `/v1/conversations/${encodeURIComponent(conversations[0].chatId)}/avatar`,
            { cookie: cookiePair },
        );
        const avReval = await rawHttpGet(
            `/v1/conversations/${encodeURIComponent(conversations[0].chatId)}/avatar`,
            {
                cookie: cookiePair,
                ...(avFirst.headers.etag ? { 'if-none-match': avFirst.headers.etag } : {}),
            },
        );

        const apiConvTimes = [];
        for (let r = 0; r < 40; r++) {
            const a0 = performance.now();
            await rawHttpGet('/v1/conversations', { cookie: cookiePair, 'accept-encoding': 'br, gzip' });
            apiConvTimes.push(performance.now() - a0);
        }

        const apiHealthTimes = [];
        for (let r = 0; r < 60; r++) {
            const a0 = performance.now();
            await rawHttpGet('/v1/health', { cookie: cookiePair });
            apiHealthTimes.push(performance.now() - a0);
        }

        // 3. Real Chromium Browser Benchmark via Playwright
        const browser = await chromium.launch({ headless: true });
        try {
            const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
            // Pre-authenticate via /auth/login inside browser context so we benchmark real steady-state page load
            const loginPage = await context.newPage();
            await loginPage.goto(base + '/', { waitUntil: 'domcontentloaded' });
            await loginPage.evaluate(async (tok) => {
                await fetch('/auth/login', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ token: tok }),
                });
            }, webguiToken);
            await loginPage.close();

            // 3a. Cold authenticated app load (171 chats)
            const page = await context.newPage();
            let bootRequests = 0;
            let bootBytes = 0;
            page.on('response', async (resp) => {
                bootRequests++;
                try {
                    const cl = Number(resp.headers()['content-length'] || 0);
                    if (cl > 0) bootBytes += cl;
                } catch {}
            });

            const bootT0 = performance.now();
            await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('.chat-row', { timeout: 10000 });
            await page.waitForFunction(() => document.querySelectorAll('.chat-row').length === 171, { timeout: 10000 });
            const browserBootMs = +(performance.now() - bootT0).toFixed(2);
            const bootReqSnap = bootRequests;
            const bootBytesSnap = bootBytes;

            // 3b. Chat switch benchmark across 5 chats (120 msgs each)
            const switchTimes = [];
            for (let i = 0; i < 5; i++) {
                const cid = conversations[i].chatId;
                const sw0 = performance.now();
                await page.click(`.chat-row[data-chat-id="${cid}"]`);
                await page.waitForFunction(
                    (expected) =>
                        document.getElementById('messages-scroll')?.dataset.renderedChatId === expected &&
                        document.querySelectorAll('.msg-row').length === 60,
                    cid,
                    { timeout: 10000 },
                );
                switchTimes.push(performance.now() - sw0);
            }

            // 3c. WS event burst benchmark (5 rapid status/update events on active chat)
            // Attach MutationObserver to measure DOM churn on chat-list + messages-scroll
            await page.evaluate(() => {
                window.__perfMutations = { chatListAdded: 0, chatListRemoved: 0, msgsAdded: 0, msgsRemoved: 0 };
                const obs1 = new MutationObserver((recs) => {
                    for (const r of recs) {
                        window.__perfMutations.chatListAdded += r.addedNodes.length;
                        window.__perfMutations.chatListRemoved += r.removedNodes.length;
                    }
                });
                const obs2 = new MutationObserver((recs) => {
                    for (const r of recs) {
                        window.__perfMutations.msgsAdded += r.addedNodes.length;
                        window.__perfMutations.msgsRemoved += r.removedNodes.length;
                    }
                });
                obs1.observe(document.getElementById('chat-list'), { childList: true });
                obs2.observe(document.getElementById('messages-scroll'), { childList: true });
            });

            // Wait briefly for WS to be open
            await page.waitForTimeout(150);
            const convCallsBeforeBurst = runtimeConvCalls;
            const msgCallsBeforeBurst = runtimeMsgCalls;
            const activeCid = conversations[4].chatId;

            const burstT0 = performance.now();
            for (let b = 0; b < 5; b++) {
                emitRuntime({
                    type: b === 0 ? 'conversation.updated' : 'message.status',
                    chatId: activeCid,
                    dedupeKey: `ws-burst-${Date.now()}-${b}`,
                    payload: { chatId: activeCid, messageId: `m-burst-${b}`, status: 'delivered' },
                });
            }
            // Wait for any debounced/in-flight refreshes to settle
            await page.waitForTimeout(450);
            const burstConvCalls = runtimeConvCalls - convCallsBeforeBurst;
            const burstMsgCalls = runtimeMsgCalls - msgCallsBeforeBurst;
            const burstMutations = await page.evaluate(() => window.__perfMutations);

            // 3d. Search filter across 171 chats (5 keystrokes)
            await page.click('#search-toggle');
            const searchT0 = performance.now();
            for (const ch of ['k', 'o', 'n', 't', '1']) {
                await page.keyboard.type(ch);
            }
            const searchFilterMs = +(performance.now() - searchT0).toFixed(2);

            await page.close();

            const report = {
                sqlite: {
                    lookup2000Ms: sqliteLookup2000Ms,
                    lookupUsPerOp: +((sqliteLookup2000Ms * 1000) / 2000).toFixed(1),
                    append200Ms: sqliteAppend200Ms,
                    appendMsPerOp: +(sqliteAppend200Ms / 200).toFixed(2),
                    send60Ms: sqliteSend60Ms,
                    sendMsPerOp: +(sqliteSend60Ms / 60).toFixed(2),
                },
                http: {
                    staticAssetsCount: assetPaths.length,
                    staticColdWireBytes,
                    staticRevalWireBytes,
                    static304Count,
                    staticBurst25: stats(staticTimes),
                    convWireBytes: convWire.wireBytes,
                    convEncoding: convWire.headers['content-encoding'] || 'none',
                    msg120WireBytes: msgWire.wireBytes,
                    msg120Encoding: msgWire.headers['content-encoding'] || 'none',
                    avatarRevalStatus: avReval.status,
                    apiConv40: stats(apiConvTimes),
                    apiHealth60: stats(apiHealthTimes),
                },
                browser: {
                    bootMs: browserBootMs,
                    bootRequests: bootReqSnap,
                    bootBytes: bootBytesSnap,
                    chatSwitch120Msgs: stats(switchTimes),
                    wsBurst5Events: {
                        convHttpCalls: burstConvCalls,
                        msgHttpCalls: burstMsgCalls,
                        ...burstMutations,
                    },
                    search5CharsMs: searchFilterMs,
                },
            };

            console.log(JSON.stringify(report, null, 2));
        } finally {
            await browser.close();
        }
    } finally {
        await server.close();
        meta.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

await runBenchmark();
