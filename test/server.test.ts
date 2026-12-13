import assert from 'node:assert/strict';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

import { AuthEngine } from '../src/auth.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import type {
    ConversationSummary,
    MediaPayload,
    MessageRecord,
    RuntimeEvent,
    RuntimeStatus,
    ThreemaRuntime,
} from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

class MockThreemaRuntime implements ThreemaRuntime {
    public sendCalls = 0;
    public fileSendCalls = 0;
    public readCalls = 0;
    public nextSendDelayMs = 0;
    public failNextSend = false;
    private _listeners = new Set<(ev: RuntimeEvent) => void>();

    private _conversations: ConversationSummary[] = [
        {
            chatId: 'contact:ECHOECHO',
            type: 'contact',
            identity: 'ECHOECHO',
            displayName: 'Threema Echo',
            unreadCount: 1,
            totalMessageCount: 2,
            pinned: false,
            archived: false,
            isTyping: false,
        },
        {
            chatId: 'contact:PRIVATE1',
            type: 'contact',
            identity: 'PRIVATE1',
            displayName: 'Private Chat',
            unreadCount: 3,
            totalMessageCount: 10,
            pinned: true,
            archived: false,
            isTyping: false,
        },
    ];

    public emit(ev: RuntimeEvent): void {
        for (const fn of this._listeners) {
            fn(ev);
        }
    }

    public getStatus(): RuntimeStatus {
        return {
            state: 'ready',
            connected: true,
            ready: true,
            pinsLoaded: true,
            pinCount: 2,
            identity: 'ALEX0001',
        };
    }

    public async listConversations(): Promise<ConversationSummary[]> {
        return [...this._conversations];
    }

    public async getConversation(chatId: string): Promise<ConversationSummary | null> {
        return this._conversations.find((c) => c.chatId === chatId) ?? null;
    }

    public async getMessages(chatId: string): Promise<MessageRecord[]> {
        return [
            {
                id: 'm1',
                chatId,
                ordinal: 1,
                kind: 'regular',
                direction: 'inbound',
                sender: { type: 'contact', identity: 'ECHOECHO', name: 'Threema Echo' },
                text: 'hi from mock',
                status: { createdAt: '2026-12-13T12:00:00.000Z' },
            },
        ];
    }

    public async sendTextMessage(): Promise<{ threemaMsgId: string }> {
        this.sendCalls++;
        if (this.nextSendDelayMs > 0) {
            const d = this.nextSendDelayMs;
            this.nextSendDelayMs = 0;
            await new Promise((r) => setTimeout(r, d));
        }
        if (this.failNextSend) {
            this.failNextSend = false;
            throw new Error('simulated transport drop');
        }
        return { threemaMsgId: `threema-msg-${this.sendCalls}` };
    }

    public async sendFileMessage(): Promise<{ threemaMsgId: string }> {
        this.fileSendCalls++;
        return { threemaMsgId: `threema-file-${this.fileSendCalls}` };
    }

    public retryCalls: Array<{ chatId: string; messageId: string }> = [];

    public async retryPendingMessage(chatId: string, messageId: string): Promise<{ ok: boolean; alreadySent?: boolean; reason?: string }> {
        this.retryCalls.push({ chatId, messageId });
        if (messageId === '404') return { ok: false, reason: 'not_found' };
        if (messageId === '409') return { ok: false, reason: 'in_flight' };
        if (messageId === '201') return { ok: true, alreadySent: true };
        return { ok: true, alreadySent: false };
    }

    public async markRead(): Promise<void> {
        this.readCalls++;
    }

    public async getMedia(): Promise<MediaPayload | null> {
        return {
            bytes: new Uint8Array([1, 2, 3, 4]),
            mediaType: 'image/png',
            fileName: 'photo.png',
        };
    }

    public async getAvatar(chatId: string): Promise<MediaPayload | null> {
        if (chatId === 'contact:ECHOECHO') {
            return {
                bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
                mediaType: 'image/jpeg',
            };
        }
        return null;
    }

    public onEvent(listener: (event: RuntimeEvent) => void): () => void {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }

    public async close(): Promise<void> {
        this._listeners.clear();
    }
}

describe('ThreemaCoreServer HTTP + WebSocket API', () => {
    const webguiToken = 'webgui-token-super-secret-01';
    const assistToken = 'assist-token-super-secret-02';
    let runtime: MockThreemaRuntime;
    let meta: CoreMetaStore;
    let server: ThreemaCoreServer;
    let baseUrl: string;
    let wsUrl: string;

    before(async () => {
        runtime = new MockThreemaRuntime();
        meta = new CoreMetaStore(':memory:');
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [
                { id: 'gui', tokenSha256Hex: sha256Hex(webguiToken), scope: 'webgui' },
                {
                    id: 'assist',
                    tokenSha256Hex: sha256Hex(assistToken),
                    scope: 'assist',
                    readAllowlist: ['contact:ECHOECHO'],
                    sendAllowlist: ['contact:ECHOECHO'],
                },
            ],
        });
        server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime,
            webDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web'),
            sendTimeoutMs: 100,
        });
        const addr = await server.start();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        wsUrl = `ws://127.0.0.1:${addr.port}/v1/events`;
    });

    after(async () => {
        await server.close();
        meta.close();
    });

    it('rejects unauthenticated requests and enforces assist read/media allowlist', async () => {
        const noAuth = await fetch(`${baseUrl}/v1/health`);
        assert.equal(noAuth.status, 401);

        const health = await fetch(`${baseUrl}/v1/health`, {
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        assert.equal(health.status, 200);
        const hJson = (await health.json()) as { profile: string; pinsLoaded: boolean; ready: boolean };
        assert.equal(hJson.profile, 'alex');
        assert.equal(hJson.pinsLoaded, true);
        assert.equal(hJson.ready, true);

        // WebGUI sees both conversations; assist sees ONLY ECHOECHO
        const guiList = (await (
            await fetch(`${baseUrl}/v1/conversations`, { headers: { authorization: `Bearer ${webguiToken}` } })
        ).json()) as { count: number };
        assert.equal(guiList.count, 2);

        const assistList = (await (
            await fetch(`${baseUrl}/v1/conversations`, { headers: { authorization: `Bearer ${assistToken}` } })
        ).json()) as { count: number; conversations: Array<{ chatId: string }> };
        assert.equal(assistList.count, 1);
        assert.equal(assistList.conversations[0]?.chatId, 'contact:ECHOECHO');

        // Assist forbidden from reading private chat messages or media
        const privRead = await fetch(`${baseUrl}/v1/conversations/contact:PRIVATE1/messages`, {
            headers: { authorization: `Bearer ${assistToken}` },
        });
        assert.equal(privRead.status, 403);

        const privMedia = await fetch(`${baseUrl}/v1/conversations/contact:PRIVATE1/messages/m1/media`, {
            headers: { authorization: `Bearer ${assistToken}` },
        });
        assert.equal(privMedia.status, 403);

        // Path traversal / malformed chatId fails closed with 400
        const badChat = await fetch(`${baseUrl}/v1/conversations/..%2Fetc%2Fpasswd/messages`, {
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        assert.equal(badChat.status, 400);
    });

    it('enforces idempotency replay, payload conflict, and unknown-outcome-on-timeout', async () => {
        const beforeCalls = runtime.sendCalls;

        // Missing Idempotency-Key -> 400
        const noKey = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${assistToken}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ type: 'text', text: 'hello' }),
        });
        assert.equal(noKey.status, 400);

        // First send -> 200, calls runtime once
        const first = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${assistToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'idem-key-0001',
            },
            body: JSON.stringify({ type: 'text', text: 'hello' }),
        });
        assert.equal(first.status, 200);
        const fJson = (await first.json()) as { replayed: boolean; threemaMessageId: string };
        assert.equal(fJson.replayed, false);
        assert.equal(runtime.sendCalls, beforeCalls + 1);

        // Exact retry -> 200 cached replay, ZERO additional runtime calls!
        const replay = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${assistToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'idem-key-0001',
            },
            body: JSON.stringify({ type: 'text', text: 'hello' }),
        });
        assert.equal(replay.status, 200);
        const rJson = (await replay.json()) as { replayed: boolean; threemaMessageId: string };
        assert.equal(rJson.replayed, true);
        assert.equal(rJson.threemaMessageId, fJson.threemaMessageId);
        assert.equal(runtime.sendCalls, beforeCalls + 1);

        // Same key with different text -> 409 Conflict
        const conflict = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${assistToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'idem-key-0001',
            },
            body: JSON.stringify({ type: 'text', text: 'tampered' }),
        });
        assert.equal(conflict.status, 409);

        // Timeout -> 504 SEND_OUTCOME_UNKNOWN, and subsequent retry with same key -> 409 IN_FLIGHT_OR_UNKNOWN (never double-sends!)
        runtime.nextSendDelayMs = 250;
        const timedOut = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${assistToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'idem-key-timeout-1',
            },
            body: JSON.stringify({ type: 'text', text: 'slow msg' }),
        });
        assert.equal(timedOut.status, 504);
        const callsAfterTimeout = runtime.sendCalls;

        const retryAfterTimeout = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${assistToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'idem-key-timeout-1',
            },
            body: JSON.stringify({ type: 'text', text: 'slow msg' }),
        });
        assert.equal(retryAfterTimeout.status, 409);
        assert.equal(runtime.sendCalls, callsAfterTimeout);
    });

    it('requires human-minted single-use bound approval for assist send outside sendAllowlist', async () => {
        // Assist cannot send directly to PRIVATE1
        const denied = await fetch(`${baseUrl}/v1/conversations/contact:PRIVATE1/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${assistToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'idem-key-priv-01',
            },
            body: JSON.stringify({ type: 'text', text: 'Hey Alice!' }),
        });
        assert.equal(denied.status, 403);

        // Assist cannot mint its own approval!
        const selfMint = await fetch(`${baseUrl}/v1/approvals`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${assistToken}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ chatId: 'contact:PRIVATE1', text: 'Hey Alice!' }),
        });
        assert.equal(selfMint.status, 403);

        // WebGUI mints bound approval for exact (chatId, text)
        const mintRes = await fetch(`${baseUrl}/v1/approvals`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${webguiToken}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ chatId: 'contact:PRIVATE1', text: 'Hey Alice!' }),
        });
        assert.equal(mintRes.status, 201);
        const { approvalToken } = (await mintRes.json()) as { approvalToken: string };

        // Assist send with tampered text is rejected
        const tampered = await fetch(`${baseUrl}/v1/conversations/contact:PRIVATE1/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${assistToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'idem-key-priv-02',
            },
            body: JSON.stringify({ type: 'text', text: 'Different text', approvalToken }),
        });
        assert.equal(tampered.status, 403);

        // Assist send with exact bound payload succeeds once
        const okSend = await fetch(`${baseUrl}/v1/conversations/contact:PRIVATE1/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${assistToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'idem-key-priv-03',
            },
            body: JSON.stringify({ type: 'text', text: 'Hey Alice!', approvalToken }),
        });
        assert.equal(okSend.status, 200);

        // Reusing same single-use approval token on a new key is rejected!
        const replayApproval = await fetch(`${baseUrl}/v1/conversations/contact:PRIVATE1/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${assistToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'idem-key-priv-04',
            },
            body: JSON.stringify({ type: 'text', text: 'Hey Alice!', approvalToken }),
        });
        assert.equal(replayApproval.status, 403);
    });

    it('filters WebSocket /v1/events strictly by token scope and supports cursor replay', async () => {
        const assistEvents: Array<{ seq: number; chatId: string | null; type: string }> = [];

        const ws = new WebSocket(`${wsUrl}?afterSeq=0`, {
            headers: { authorization: `Bearer ${assistToken}` },
        });

        await new Promise<void>((resolve, reject) => {
            ws.once('open', () => resolve());
            ws.once('error', reject);
        });

        ws.on('message', (data) => {
            assistEvents.push(JSON.parse(data.toString()) as { seq: number; chatId: string | null; type: string });
        });

        // Emit one private event (MUST NOT reach assist!) and one allowlisted event (MUST reach assist!)
        runtime.emit({
            type: 'message.received',
            chatId: 'contact:PRIVATE1',
            dedupeKey: 'in:priv:1',
            payload: { text: 'top secret' },
        });
        runtime.emit({
            type: 'message.received',
            chatId: 'contact:ECHOECHO',
            dedupeKey: 'in:echo:1',
            payload: { text: 'visible echo' },
        });

        await new Promise((r) => setTimeout(r, 100));
        ws.close();

        assert.ok(assistEvents.some((e) => e.chatId === 'contact:ECHOECHO' && e.type === 'message.received'));
        assert.equal(
            assistEvents.some((e) => e.chatId === 'contact:PRIVATE1'),
            false,
            'PRIVATE1 events must NEVER leak to assist WebSocket subscriber',
        );
    });

    it('enforces webgui-only HttpOnly cookie sessions, Clear-Site-Data logout, and Fetch Metadata CSRF guard', async () => {
        // Cross-site fetch to API is blocked before auth
        const crossSite = await fetch(`${baseUrl}/v1/health`, {
            headers: {
                authorization: `Bearer ${webguiToken}`,
                'sec-fetch-site': 'cross-site',
                'sec-fetch-mode': 'cors',
                'sec-fetch-dest': 'empty',
            },
        });
        assert.equal(crossSite.status, 403);

        // Assist token cannot log into WebGUI browser session!
        const assistLogin = await fetch(`${baseUrl}/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: assistToken }),
        });
        assert.equal(assistLogin.status, 401);

        // WebGUI token login over proxied HTTPS mints __Host- Secure HttpOnly SameSite=Strict cookie
        const httpsLogin = await fetch(`${baseUrl}/auth/login`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-forwarded-proto': 'https',
            },
            body: JSON.stringify({ token: webguiToken }),
        });
        assert.equal(httpsLogin.status, 200);
        const setCookie = httpsLogin.headers.get('set-cookie') ?? '';
        assert.match(setCookie, /^__Host-threema_session=/);
        assert.match(setCookie, /HttpOnly/);
        assert.match(setCookie, /Secure/);
        assert.match(setCookie, /SameSite=Strict/);
        const cookiePair = setCookie.split(';')[0]!;

        // Cookie authenticates both HTTP API and WS /v1/events
        const authedHealth = await fetch(`${baseUrl}/v1/health`, {
            headers: { cookie: cookiePair },
        });
        assert.equal(authedHealth.status, 200);

        // Logout invalidates session and emits Clear-Site-Data
        const logout = await fetch(`${baseUrl}/auth/logout`, {
            method: 'POST',
            headers: { cookie: cookiePair },
        });
        assert.equal(logout.status, 200);
        assert.match(logout.headers.get('clear-site-data') ?? '', /"cookies"/);

        // Old cookie is immediately rejected
        const afterLogout = await fetch(`${baseUrl}/v1/health`, {
            headers: { cookie: cookiePair },
        });
        assert.equal(afterLogout.status, 401);
    });

    it('supports idempotent image/file uploads with scope enforcement and conflict detection', async () => {
        const pngSample = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
        const beforeFiles = runtime.fileSendCalls;

        // Assist forbidden from sending file to non-allowlisted chat
        const denied = await fetch(`${baseUrl}/v1/conversations/contact:PRIVATE1/files`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${assistToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'file-idem-0001',
            },
            body: JSON.stringify({ fileName: 'shot.png', mediaType: 'image/png', dataBase64: pngSample }),
        });
        assert.equal(denied.status, 403);

        // WebGUI upload succeeds once
        const ok1 = await fetch(`${baseUrl}/v1/conversations/contact:PRIVATE1/files`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${webguiToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'file-idem-0002',
            },
            body: JSON.stringify({
                fileName: 'shot.png',
                mediaType: 'image/png',
                dataBase64: pngSample,
                caption: 'Screenshot',
                dimensions: { width: 100, height: 80 },
            }),
        });
        assert.equal(ok1.status, 200);
        const j1 = (await ok1.json()) as { replayed: boolean; threemaMessageId: string };
        assert.equal(j1.replayed, false);
        assert.equal(runtime.fileSendCalls, beforeFiles + 1);

        // Exact retry replays cached ack without duplicate send
        const ok2 = await fetch(`${baseUrl}/v1/conversations/contact:PRIVATE1/files`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${webguiToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'file-idem-0002',
            },
            body: JSON.stringify({
                fileName: 'shot.png',
                mediaType: 'image/png',
                dataBase64: pngSample,
                caption: 'Screenshot',
                dimensions: { width: 100, height: 80 },
            }),
        });
        assert.equal(ok2.status, 200);
        const j2 = (await ok2.json()) as { replayed: boolean; threemaMessageId: string };
        assert.equal(j2.replayed, true);
        assert.equal(j2.threemaMessageId, j1.threemaMessageId);
        assert.equal(runtime.fileSendCalls, beforeFiles + 1);

        // Different caption on same Idempotency-Key -> 409 Conflict
        const conflict = await fetch(`${baseUrl}/v1/conversations/contact:PRIVATE1/files`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${webguiToken}`,
                'content-type': 'application/json',
                'idempotency-key': 'file-idem-0002',
            },
            body: JSON.stringify({
                fileName: 'shot.png',
                mediaType: 'image/png',
                dataBase64: pngSample,
                caption: 'Changed caption',
            }),
        });
        assert.equal(conflict.status, 409);
    });

    it('serves contact/group avatars with strict scope enforcement', async () => {
        const ok = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/avatar`, {
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        assert.equal(ok.status, 200);
        assert.equal(ok.headers.get('content-type'), 'image/jpeg');
        const bytes = new Uint8Array(await ok.arrayBuffer());
        assert.equal(bytes.length, 4);

        // Missing avatar -> 404
        const missing = await fetch(`${baseUrl}/v1/conversations/contact:PRIVATE1/avatar`, {
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        assert.equal(missing.status, 404);

        // Assist cannot probe private avatar -> 403
        const forbidden = await fetch(`${baseUrl}/v1/conversations/contact:PRIVATE1/avatar`, {
            headers: { authorization: `Bearer ${assistToken}` },
        });
        assert.equal(forbidden.status, 403);
    });

    it('serves PWA manifest, service worker, PNG icons, and Trusted Types CSP headers', async () => {
        const indexRes = await fetch(`${baseUrl}/`);
        assert.equal(indexRes.status, 200);
        const csp = indexRes.headers.get('content-security-policy') ?? '';
        assert.match(csp, /manifest-src 'self'/);
        assert.match(csp, /worker-src 'self'/);
        assert.match(csp, /require-trusted-types-for 'script'/);
        assert.match(csp, /trusted-types threema-sw/);

        const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
        assert.equal(manifestRes.status, 200);
        assert.equal(manifestRes.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
        const manifest = (await manifestRes.json()) as {
            id: string;
            display: string;
            theme_color: string;
            icons: Array<{ src: string; sizes: string; purpose?: string }>;
        };
        assert.equal(manifest.id, '/');
        assert.equal(manifest.display, 'standalone');
        assert.equal(manifest.theme_color, '#242422');
        assert.ok(manifest.icons.some((i) => i.src === '/icon-192.png' && i.sizes === '192x192'));
        assert.ok(manifest.icons.some((i) => i.src === '/icon-512.png' && i.sizes === '512x512'));
        assert.ok(manifest.icons.some((i) => i.src === '/icon-maskable-512.png' && i.purpose === 'maskable'));

        const themeInitRes = await fetch(`${baseUrl}/theme-init.js`);
        assert.equal(themeInitRes.status, 200);
        assert.equal(themeInitRes.headers.get('content-type'), 'application/javascript; charset=utf-8');

        const darkDoodleRes = await fetch(`${baseUrl}/doodle-dark.svg`);
        assert.equal(darkDoodleRes.status, 200);
        assert.equal(darkDoodleRes.headers.get('content-type'), 'image/svg+xml; charset=utf-8');

        const swRes = await fetch(`${baseUrl}/sw.js`);
        assert.equal(swRes.status, 200);
        assert.equal(swRes.headers.get('content-type'), 'application/javascript; charset=utf-8');
        assert.equal(swRes.headers.get('service-worker-allowed'), '/');
        assert.equal(swRes.headers.get('cache-control'), 'no-cache');

        for (const iconPath of [
            '/icon-192.png',
            '/icon-512.png',
            '/icon-maskable-192.png',
            '/icon-maskable-512.png',
            '/apple-touch-icon.png',
        ]) {
            const iconRes = await fetch(`${baseUrl}${iconPath}`);
            assert.equal(iconRes.status, 200, `${iconPath} should return 200`);
            assert.equal(iconRes.headers.get('content-type'), 'image/png');
            const bytes = new Uint8Array(await iconRes.arrayBuffer());
            assert.deepEqual(Array.from(bytes.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47], `${iconPath} must be valid PNG`);
        }

        const tokensRes = await fetch(`${baseUrl}/tokens.css`);
        assert.equal(tokensRes.status, 200);
        const regRes = await fetch(`${baseUrl}/themes/registry.json`);
        assert.equal(regRes.status, 200);
        const nordRes = await fetch(`${baseUrl}/themes/nord.css`);
        assert.equal(nordRes.status, 200);
        const fontCssRes = await fetch(`${baseUrl}/fonts/geist.css`);
        assert.equal(fontCssRes.status, 200);
        const woffRes = await fetch(`${baseUrl}/fonts/geist-latin.woff2`);
        assert.equal(woffRes.status, 200);
        assert.equal(woffRes.headers.get('content-type'), 'font/woff2');
        assert.match(woffRes.headers.get('cache-control') ?? '', /immutable/);

        const emojiJsRes = await fetch(`${baseUrl}/emoji-render.js`);
        assert.equal(emojiJsRes.status, 200);
        assert.equal(emojiJsRes.headers.get('content-type'), 'application/javascript; charset=utf-8');

        // Self-hosted Twemoji SVGs (direct + fe0f-stripped ZWJ fallback + traversal rejection)
        const joySvgRes = await fetch(`${baseUrl}/emoji/twemoji/1f602.svg`);
        assert.equal(joySvgRes.status, 200);
        assert.equal(joySvgRes.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
        assert.match(joySvgRes.headers.get('cache-control') ?? '', /immutable/);
        assert.match(joySvgRes.headers.get('content-security-policy') ?? '', /sandbox/);
        assert.match(await joySvgRes.text(), /^<svg\b/);

        const eyeBubbleRes = await fetch(`${baseUrl}/emoji/twemoji/1f441-fe0f-200d-1f5e8-fe0f.svg`);
        assert.equal(eyeBubbleRes.status, 200);
        assert.equal(eyeBubbleRes.headers.get('content-type'), 'image/svg+xml; charset=utf-8');

        const badEmojiPath = await fetch(`${baseUrl}/emoji/twemoji/..%2Fpackage.json`);
        assert.equal(badEmojiPath.status, 401);

        const badEmojiAuthed = await fetch(`${baseUrl}/emoji/twemoji/..%2Fpackage.json`, {
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        assert.equal(badEmojiAuthed.status, 404);

        const missingEmoji = await fetch(`${baseUrl}/emoji/twemoji/10ffff.svg`);
        assert.equal(missingEmoji.status, 404);
    });

    it('syncs webgui-only UI preferences (theme, font, colorScheme) with fail-closed validation and WS broadcast', async () => {
        // Assist scope must be denied
        const assistGet = await fetch(`${baseUrl}/v1/ui-prefs`, {
            headers: { authorization: `Bearer ${assistToken}` },
        });
        assert.equal(assistGet.status, 403);

        const assistPatch = await fetch(`${baseUrl}/v1/ui-prefs`, {
            method: 'PATCH',
            headers: { authorization: `Bearer ${assistToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ theme: 'nord' }),
        });
        assert.equal(assistPatch.status, 403);

        // Unknown theme / font rejected fail-closed
        const badTheme = await fetch(`${baseUrl}/v1/ui-prefs`, {
            method: 'PATCH',
            headers: { authorization: `Bearer ${webguiToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ theme: '../etc/passwd' }),
        });
        assert.equal(badTheme.status, 400);

        const badFont = await fetch(`${baseUrl}/v1/ui-prefs`, {
            method: 'PATCH',
            headers: { authorization: `Bearer ${webguiToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ font: 'comic-sans' }),
        });
        assert.equal(badFont.status, 400);

        // Listen on both webgui and assist WS to verify broadcast scoping
        const webguiEvents: Array<{ type: string; payload?: Record<string, unknown> }> = [];
        const assistEvents: Array<{ type: string }> = [];
        const wsGui = new WebSocket(`${wsUrl}?afterSeq=999999`, {
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        const wsAssist = new WebSocket(`${wsUrl}?afterSeq=999999`, {
            headers: { authorization: `Bearer ${assistToken}` },
        });
        await Promise.all([
            new Promise<void>((res, rej) => {
                wsGui.once('open', () => res());
                wsGui.once('error', rej);
            }),
            new Promise<void>((res, rej) => {
                wsAssist.once('open', () => res());
                wsAssist.once('error', rej);
            }),
        ]);
        wsGui.on('message', (d) => webguiEvents.push(JSON.parse(d.toString()) as { type: string; payload?: Record<string, unknown> }));
        wsAssist.on('message', (d) => assistEvents.push(JSON.parse(d.toString()) as { type: string }));

        const okPatch = await fetch(`${baseUrl}/v1/ui-prefs`, {
            method: 'PATCH',
            headers: { authorization: `Bearer ${webguiToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ theme: 'nord', font: 'atkinson', colorScheme: 'dark' }),
        });
        assert.equal(okPatch.status, 200);
        const updated = (await okPatch.json()) as { theme: string; font: string; colorScheme: string; revision: number };
        assert.equal(updated.theme, 'nord');
        assert.equal(updated.font, 'atkinson');
        assert.equal(updated.colorScheme, 'dark');
        assert.ok(updated.revision >= 1);

        // Read back persisted value
        const readBack = (await (
            await fetch(`${baseUrl}/v1/ui-prefs`, { headers: { authorization: `Bearer ${webguiToken}` } })
        ).json()) as { theme: string; font: string; colorScheme: string; revision: number };
        assert.deepEqual(readBack.theme, 'nord');
        assert.deepEqual(readBack.font, 'atkinson');
        assert.deepEqual(readBack.colorScheme, 'dark');
        assert.equal(readBack.revision, updated.revision);

        await new Promise((r) => setTimeout(r, 80));
        wsGui.close();
        wsAssist.close();

        assert.ok(
            webguiEvents.some((e) => e.type === 'ui.prefs.updated' && e.payload?.theme === 'nord' && e.payload?.font === 'atkinson'),
            'webgui WS subscriber must receive ui.prefs.updated event',
        );
        assert.equal(
            assistEvents.some((e) => e.type === 'ui.prefs.updated'),
            false,
            'assist WS subscriber must NEVER receive ui.prefs.updated events',
        );
    });

    it('enforces webgui-only scope and validation on POST /v1/conversations/:chatId/messages/:messageId/retry', async () => {
        // assist scope must be denied (403)
        const assistRes = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/messages/123456789/retry`, {
            method: 'POST',
            headers: { authorization: `Bearer ${assistToken}` },
        });
        assert.equal(assistRes.status, 403);

        // non-numeric messageId must be rejected (400)
        const badId = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/messages/not-numeric/retry`, {
            method: 'POST',
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        assert.equal(badId.status, 400);

        // not_found -> 404, in_flight -> 409
        const nf = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/messages/404/retry`, {
            method: 'POST',
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        assert.equal(nf.status, 404);

        const inflight = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/messages/409/retry`, {
            method: 'POST',
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        assert.equal(inflight.status, 409);

        // valid pending retry -> 200 alreadySent=false; already sent -> 200 alreadySent=true
        const okRes = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/messages/987654321/retry`, {
            method: 'POST',
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        assert.equal(okRes.status, 200);
        assert.deepEqual(await okRes.json(), {
            ok: true,
            chatId: 'contact:ECHOECHO',
            messageId: '987654321',
            alreadySent: false,
        });

        const alreadyRes = await fetch(`${baseUrl}/v1/conversations/contact:ECHOECHO/messages/201/retry`, {
            method: 'POST',
            headers: { authorization: `Bearer ${webguiToken}` },
        });
        assert.equal(alreadyRes.status, 200);
        assert.deepEqual(await alreadyRes.json(), {
            ok: true,
            chatId: 'contact:ECHOECHO',
            messageId: '201',
            alreadySent: true,
        });
    });
});
