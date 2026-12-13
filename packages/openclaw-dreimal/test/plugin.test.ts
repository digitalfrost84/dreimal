import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { AuthEngine } from '../../../src/auth.ts';
import { CoreMetaStore, sha256Hex } from '../../../src/meta-store.ts';
import type {
    ConversationSummary,
    MediaPayload,
    MessageRecord,
    RuntimeEvent,
    RuntimeStatus,
    ThreemaRuntime,
} from '../../../src/runtime-types.ts';
import { ThreemaCoreServer } from '../../../src/server.ts';
import { threemaCorePlugin } from '../src/channel.ts';
import { ThreemaCoreClient, type ThreemaCoreEvent } from '../src/client.ts';
import {
    evaluateInboundAccess,
    listThreemaCoreAccountIds,
    normalizeThreemaTarget,
    resolveThreemaCoreAccount,
} from '../src/config.ts';
import { chunkThreemaText, markdownToThreema } from '../src/markdown-to-threema.ts';

class PluginTestRuntime implements ThreemaRuntime {
    public sentTexts: Array<{ chatId: string; text: string }> = [];
    public sentFiles: Array<{ chatId: string; fileName: string; mediaType: string }> = [];
    private _listeners = new Set<(ev: RuntimeEvent) => void>();

    private _conversations: ConversationSummary[] = [
        {
            chatId: 'contact:ECHOECHO',
            type: 'contact',
            identity: 'ECHOECHO',
            displayName: 'Echo Test',
            unreadCount: 0,
            totalMessageCount: 1,
            pinned: false,
            archived: false,
            isTyping: false,
        },
        {
            chatId: 'contact:PRIVATE1',
            type: 'contact',
            identity: 'PRIVATE1',
            displayName: 'Private Chat',
            unreadCount: 0,
            totalMessageCount: 1,
            pinned: false,
            archived: false,
            isTyping: false,
        },
    ];

    public emit(ev: RuntimeEvent): void {
        for (const fn of this._listeners) fn(ev);
    }

    public getStatus(): RuntimeStatus {
        return { state: 'ready', connected: true, ready: true, pinsLoaded: true, pinCount: 4, identity: 'BOTID123' };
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
                id: 'm-1',
                chatId,
                ordinal: 1,
                kind: 'regular',
                direction: 'inbound',
                sender: { type: 'contact', identity: 'ECHOECHO', name: 'Echo Test' },
                text: 'hello bot',
                status: { createdAt: '2026-12-13T13:55:00.000Z' },
            },
        ];
    }

    public async sendTextMessage(chatId: string, input: { text: string }): Promise<{ threemaMsgId: string }> {
        this.sentTexts.push({ chatId, text: input.text });
        return { threemaMsgId: `msg-${this.sentTexts.length}` };
    }

    public async sendFileMessage(
        chatId: string,
        input: { fileName: string; mediaType: string },
    ): Promise<{ threemaMsgId: string }> {
        this.sentFiles.push({ chatId, fileName: input.fileName, mediaType: input.mediaType });
        return { threemaMsgId: `file-${this.sentFiles.length}` };
    }

    public async markRead(): Promise<void> {}

    public async getMedia(): Promise<MediaPayload | null> {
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

describe('openclaw-dreimal plugin', () => {
    const assistToken = 'assist-plugin-test-token-001';
    let runtime: PluginTestRuntime;
    let meta: CoreMetaStore;
    let server: ThreemaCoreServer;
    let baseUrl: string;
    let tmpDir: string;
    let tokenFilePath: string;

    before(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-dreimal-test-'));
        tokenFilePath = path.join(tmpDir, 'alex.assist.token');
        fs.writeFileSync(tokenFilePath, `${assistToken}\n`, { mode: 0o600 });

        runtime = new PluginTestRuntime();
        meta = new CoreMetaStore(':memory:');
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [
                {
                    id: 'openclaw-assist',
                    tokenSha256Hex: sha256Hex(assistToken),
                    scope: 'assist',
                    readAllowlist: ['contact:ECHOECHO'],
                    sendAllowlist: ['contact:ECHOECHO'],
                },
            ],
        });
        server = new ThreemaCoreServer({ host: '127.0.0.1', port: 0, auth, meta, runtime });
        const addr = await server.start();
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    after(async () => {
        await server.close();
        meta.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('formats Markdown cleanly to Threema syntax without leaking backticks or unsupported Markdown', () => {
        const md = [
            '## **Status**',
            '**Alles ok** mit _kursiv_ und *nativ fett* und [Repo](https://example.com/a_b_c) und ~~alt~~ plus `code **raw**`',
            '- Punkt eins',
            '* Punkt zwei mit `HD-1080p`',
            '---',
            '```bash',
            'mongo-ctl radarr queue',
            '```',
            '',
            '| Dienst | Status |',
            '| --- | --- |',
            '| Radarr | aktiv |',
            '| SABnzbd | 22% |',
        ].join('\n');

        const formatted = markdownToThreema(md);
        assert.equal(formatted.includes('`'), false, 'must never emit backticks (unsupported in Threema)');
        assert.equal(
            formatted,
            [
                '*Status*',
                '*Alles ok* mit _kursiv_ und *nativ fett* und Repo (https://example.com/a_b_c) und ~alt~ plus code **raw**',
                '• Punkt eins',
                '• Punkt zwei mit HD-1080p',
                '',
                'mongo-ctl radarr queue',
                '',
                '• Radarr: aktiv',
                '• SABnzbd: 22%',
            ].join('\n'),
        );

        // Native Threema *bold* written directly by an agent must remain *bold* (not become _italic_)
        assert.equal(
            markdownToThreema('*You Can See Everything (2026)* ist in Radarr eingereiht.'),
            '*You Can See Everything (2026)* ist in Radarr eingereiht.',
        );

        // Real-world Mongo Odyssey reply: zero backticks, clean *bold*, intact ~26 GB / ~114 GB & filenames
        const mongoMsg =
            '**The Odyssey (2026)** ist jetzt in Radarr angelegt (Profil `HD-1080p`, monitored) und die Suche wurde ausgelöst.\n\n' +
            'Allerdings hat Radarr bisher **noch keinen Download gegrabbt** (z. B. `The.Odyssey.2026.German.DL.1080p.BluRay.x264-NEXUS`, ~26 GB).\n' +
            'Platz auf `/share` ist mit ~114 GB frei genug. Schau in die **Interactive Search** oder `Ultra-HD`.';
        const formattedMongo = markdownToThreema(mongoMsg);
        assert.equal(formattedMongo.includes('`'), false);
        assert.equal(formattedMongo.includes('**'), false);
        assert.equal(
            formattedMongo,
            '*The Odyssey (2026)* ist jetzt in Radarr angelegt (Profil HD-1080p, monitored) und die Suche wurde ausgelöst.\n\n' +
                'Allerdings hat Radarr bisher *noch keinen Download gegrabbt* (z. B. The.Odyssey.2026.German.DL.1080p.BluRay.x264-NEXUS, ~26 GB).\n' +
                'Platz auf /share ist mit ~114 GB frei genug. Schau in die *Interactive Search* oder Ultra-HD.',
        );

        // Plain mode strips all *, _, ~ formatting too
        const plain = markdownToThreema('**Fett** *kursiv* ~~durch~~ `code` und ~26 GB', { mode: 'plain' });
        assert.equal(plain, 'Fett kursiv durch code und ~26 GB');

        const longText = `${'A'.repeat(180)}\n\n${'B'.repeat(180)}`;
        const chunks = chunkThreemaText(longText, 220);
        assert.equal(chunks.length, 2);
        assert.equal(chunks[0], 'A'.repeat(180));
        assert.equal(chunks[1], 'B'.repeat(180));
    });

    it('resolves multi-account Mode A (assist) and Mode B (bot) configs with tokenFile and access policies', () => {
        const cfg = {
            channels: {
                dreimal: {
                    defaultAccount: 'alex',
                    accounts: {
                        alex: {
                            name: 'Alex Assist',
                            mode: 'assist',
                            baseUrl,
                            tokenFile: tokenFilePath,
                            dmPolicy: 'allowlist',
                            allowFrom: ['ECHOECHO'],
                            groupPolicy: 'disabled',
                            autoReply: true,
                        },
                        bot: {
                            name: 'Bot',
                            mode: 'bot',
                            baseUrl: 'http://127.0.0.1:18821',
                            token: 'bot-secret-token-99999',
                            dmPolicy: 'allowlist',
                            allowFrom: ['ALEX0001'],
                            groupPolicy: 'allowlist',
                            groupAllowFrom: ['group:uid:42'],
                            requireMention: true,
                            mentionPatterns: ['@bot', '/\\bbot\\b/'],
                        },
                    },
                },
            },
        };

        assert.deepEqual(listThreemaCoreAccountIds(cfg), ['alex', 'bot']);
        assert.equal(normalizeThreemaTarget('dreimal:echoecho'), 'contact:ECHOECHO');
        assert.equal(normalizeThreemaTarget('threema-core:echoecho'), 'contact:ECHOECHO');

        const alex = resolveThreemaCoreAccount(cfg, 'alex');
        assert.equal(alex.configured, true);
        assert.equal(alex.tokenSource, 'file');
        assert.equal(alex.mode, 'assist');
        assert.equal(
            evaluateInboundAccess(alex, { chatId: 'contact:ECHOECHO', isGroup: false, text: 'hi' }).allowed,
            true,
        );
        assert.equal(
            evaluateInboundAccess(alex, { chatId: 'contact:PRIVATE1', isGroup: false, text: 'hi' }).allowed,
            false,
        );

        const bot = resolveThreemaCoreAccount(cfg, 'bot');
        assert.equal(bot.mode, 'bot');
        assert.equal(
            evaluateInboundAccess(bot, { chatId: 'group:uid:42', isGroup: true, text: 'hallo leute' }).allowed,
            false,
        );
        assert.equal(
            evaluateInboundAccess(bot, { chatId: 'group:uid:42', isGroup: true, text: 'Hey Bot, lad mal XY' }).allowed,
            true,
        );
        assert.equal(
            evaluateInboundAccess(bot, { chatId: 'group:uid:99', isGroup: true, text: '@bot hi' }).allowed,
            false,
        );
    });

    it('probes health, streams native WebSocket events with scope filtering, and sends idempotent messages', async () => {
        const cfg = {
            channels: {
                dreimal: {
                    baseUrl,
                    tokenFile: tokenFilePath,
                    mode: 'assist',
                    allowFrom: ['contact:ECHOECHO'],
                },
            },
        };

        const account = resolveThreemaCoreAccount(cfg);
        const probe = await threemaCorePlugin.status!.probeAccount!({
            account,
            timeoutMs: 5000,
            cfg: cfg as never,
        });
        assert.equal(probe.ok, true);
        assert.equal(probe.health?.scope, 'assist');

        // Outbound sendText formats Markdown and uses deterministic Idempotency-Key
        const sent1 = await threemaCorePlugin.outbound!.sendText!({
            cfg: cfg as never,
            to: 'ECHOECHO',
            text: '**Ping** from OpenClaw',
            deliveryQueueId: 'dq-001',
            deliveryPartIndex: 0,
        });
        assert.equal(sent1.channel, 'dreimal');
        assert.equal(sent1.messageId, 'msg-1');
        assert.equal(runtime.sentTexts[0]?.text, '*Ping* from OpenClaw');

        // Exact retry with same deliveryQueueId replays without double-send!
        const sent2 = await threemaCorePlugin.outbound!.sendText!({
            cfg: cfg as never,
            to: 'ECHOECHO',
            text: '**Ping** from OpenClaw',
            deliveryQueueId: 'dq-001',
            deliveryPartIndex: 0,
        });
        assert.equal(sent2.messageId, 'msg-1');
        assert.equal(runtime.sentTexts.length, 1);

        // Non-allowlisted chat fails closed with 403
        await assert.rejects(
            () =>
                threemaCorePlugin.outbound!.sendText!({
                    cfg: cfg as never,
                    to: 'contact:PRIVATE1',
                    text: 'blocked',
                }),
            /APPROVAL_REQUIRED|403/,
        );

        // Native Node 24 WebSocket stream with Sec-WebSocket-Protocol bearer auth
        const client = new ThreemaCoreClient(baseUrl, assistToken);
        const received: ThreemaCoreEvent[] = [];
        let streamHandle: { close: () => void } | undefined;

        await new Promise<void>((resolve, reject) => {
            streamHandle = client.openEventStream({
                afterSeq: 0,
                onOpen: () => {
                    runtime.emit({
                        type: 'message.received',
                        chatId: 'contact:PRIVATE1',
                        dedupeKey: 'ws-priv-1',
                        payload: { messageId: 'p-1' },
                    });
                    runtime.emit({
                        type: 'message.received',
                        chatId: 'contact:ECHOECHO',
                        dedupeKey: 'ws-echo-1',
                        payload: { messageId: 'm-1' },
                    });
                },
                onEvent: (ev) => {
                    received.push(ev);
                    if (ev.chatId === 'contact:ECHOECHO' && ev.type === 'message.received') {
                        resolve();
                    }
                },
                onError: reject,
            });
            setTimeout(() => reject(new Error('WS timeout')), 5000);
        });
        streamHandle?.close();

        assert.equal(received.some((e) => e.chatId === 'contact:PRIVATE1'), false);
        assert.equal(received.some((e) => e.chatId === 'contact:ECHOECHO' && e.type === 'message.received'), true);
    });
});
