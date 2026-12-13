import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

import { AuthEngine } from '../src/auth.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import type { ConversationSummary, ThreemaRuntime } from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

function rawGet(
    host: string,
    port: number,
    reqPath: string,
    headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
        const req = http.request({ host, port, path: reqPath, method: 'GET', headers }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
                resolve({
                    status: res.statusCode ?? 0,
                    headers: res.headers,
                    body: Buffer.concat(chunks),
                });
            });
        });
        req.on('error', reject);
        req.end();
    });
}

describe('HTTP static cache, compression, and ETag/304 negotiation', () => {
    it('negotiates br/gzip, serves 304 on ETag match, invalidates on file change, and compresses large JSON', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-perf-test-'));
        const webDir = path.join(tmpDir, 'web');
        fs.mkdirSync(webDir, { recursive: true });
        const jsPath = path.join(webDir, 'app.js');
        const initialContent = `// initial payload\n${'console.log("hello threema");\n'.repeat(80)}`;
        fs.writeFileSync(jsPath, initialContent, 'utf8');

        const meta = new CoreMetaStore(':memory:');
        const token = 'perf-test-webgui-token-123456';
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [{ id: 'webgui', scope: 'webgui', tokenSha256Hex: sha256Hex(token) }],
        });

        const conversations: ConversationSummary[] = Array.from({ length: 40 }, (_, i) => ({
            chatId: `contact:${String(10000000 + i)}`,
            type: 'contact',
            identity: String(10000000 + i),
            displayName: `Kontakt ${i}`,
            unreadCount: 0,
            totalMessageCount: 10,
            pinned: false,
            archived: false,
            isTyping: false,
            lastMessagePreview: `Beispielnachricht Nummer ${i} mit ausreichend Text fuer Kompression`,
            lastActivityAt: '2026-12-13T12:00:00.000Z',
        }));

        const avatarBytes = Buffer.alloc(4096, 0xcd);
        const runtime: ThreemaRuntime = {
            getStatus: () => ({ state: 'ready', connected: true, ready: true, pinsLoaded: true, pinCount: 1 }),
            listConversations: async () => conversations,
            getConversation: async (chatId) => conversations.find((c) => c.chatId === chatId) ?? null,
            getMessages: async () => [],
            sendTextMessage: async () => ({ threemaMsgId: 'm1' }),
            sendFileMessage: async () => ({ threemaMsgId: 'f1' }),
            markRead: async () => undefined,
            getMedia: async () => null,
            getAvatar: async () => ({ bytes: avatarBytes, mediaType: 'image/jpeg' }),
            onEvent: () => () => undefined,
            close: async () => undefined,
        };

        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime,
            webDir,
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        });
        const addr = await server.start();

        try {
            // 1. Static asset Brotli compression + ETag
            const rBr = await rawGet(addr.host, addr.port, '/app.js', { 'accept-encoding': 'br, gzip' });
            assert.equal(rBr.status, 200);
            assert.equal(rBr.headers['content-encoding'], 'br');
            assert.ok(typeof rBr.headers.etag === 'string' && rBr.headers.etag.startsWith('"'));
            assert.ok(String(rBr.headers.vary).toLowerCase().includes('accept-encoding'));
            assert.ok(rBr.body.length < Buffer.byteLength(initialContent) / 3);
            assert.equal(brotliDecompressSync(rBr.body).toString('utf8'), initialContent);

            // 2. Explicit br;q=0 falls back to gzip
            const rGz = await rawGet(addr.host, addr.port, '/app.js', { 'accept-encoding': 'br;q=0, gzip' });
            assert.equal(rGz.status, 200);
            assert.equal(rGz.headers['content-encoding'], 'gzip');
            assert.equal(gunzipSync(rGz.body).toString('utf8'), initialContent);

            // 3. Matching If-None-Match returns 304 with empty body
            const r304 = await rawGet(addr.host, addr.port, '/app.js', {
                'accept-encoding': 'br',
                'if-none-match': rBr.headers.etag,
            });
            assert.equal(r304.status, 304);
            assert.equal(r304.body.length, 0);

            // 4. Modifying file on disk invalidates fstat-pinned cache and changes ETag
            const updatedContent = `// updated payload\n${'console.log("updated threema");\n'.repeat(85)}`;
            fs.writeFileSync(jsPath, updatedContent, 'utf8');
            const rUpdated = await rawGet(addr.host, addr.port, '/app.js', {
                'accept-encoding': 'br',
                'if-none-match': rBr.headers.etag,
            });
            assert.equal(rUpdated.status, 200);
            assert.notEqual(rUpdated.headers.etag, rBr.headers.etag);
            assert.equal(brotliDecompressSync(rUpdated.body).toString('utf8'), updatedContent);

            // 5. Large dynamic JSON (/v1/conversations) compresses with Brotli
            const rConv = await rawGet(addr.host, addr.port, '/v1/conversations', {
                authorization: `Bearer ${token}`,
                'accept-encoding': 'br, gzip',
            });
            assert.equal(rConv.status, 200);
            assert.equal(rConv.headers['content-encoding'], 'br');
            const parsed = JSON.parse(brotliDecompressSync(rConv.body).toString('utf8')) as { count: number };
            assert.equal(parsed.count, 40);

            // 6. Avatar ETag + 304 Not Modified
            const cid = encodeURIComponent(conversations[0]!.chatId);
            const rAv1 = await rawGet(addr.host, addr.port, `/v1/conversations/${cid}/avatar`, {
                authorization: `Bearer ${token}`,
            });
            assert.equal(rAv1.status, 200);
            assert.ok(typeof rAv1.headers.etag === 'string');
            assert.equal(rAv1.body.length, 4096);

            const rAv304 = await rawGet(addr.host, addr.port, `/v1/conversations/${cid}/avatar`, {
                authorization: `Bearer ${token}`,
                'if-none-match': rAv1.headers.etag,
            });
            assert.equal(rAv304.status, 304);
            assert.equal(rAv304.body.length, 0);
        } finally {
            await server.close();
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
