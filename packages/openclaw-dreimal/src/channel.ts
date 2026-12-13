import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChannelPlugin, OpenClawConfig, PluginRuntime } from 'openclaw/plugin-sdk/channel-core';

import { ThreemaCoreClient, type ThreemaCoreEvent, type ThreemaCoreHealth } from './client.ts';
import {
    evaluateInboundAccess,
    isCanonicalThreemaChatId,
    listThreemaCoreAccountIds,
    normalizeThreemaTarget,
    resolveDefaultThreemaCoreAccountId,
    resolveThreemaCoreAccount,
    type ResolvedThreemaCoreAccount,
} from './config.ts';
import { chunkThreemaText, markdownToThreema } from './markdown-to-threema.ts';

let pluginRuntime: PluginRuntime | null = null;

export function setThreemaCoreRuntime(runtime: PluginRuntime): void {
    pluginRuntime = runtime;
}

export function getThreemaCoreRuntime(): PluginRuntime {
    if (!pluginRuntime) {
        throw new Error('dreimal plugin runtime is not initialized');
    }
    return pluginRuntime;
}

export interface ThreemaCoreProbeResult {
    readonly ok: boolean;
    readonly error?: string;
    readonly health?: ThreemaCoreHealth;
}

function buildIdempotencyKey(ctx: {
    readonly deliveryQueueId?: string;
    readonly deliveryPartIndex?: number;
}): string | undefined {
    if (!ctx.deliveryQueueId) return undefined;
    const raw = `oc:${ctx.deliveryQueueId}:${ctx.deliveryPartIndex ?? 0}`;
    return raw.slice(0, 128);
}

function guessMediaTypeFromName(fileName: string): string {
    const ext = path.extname(fileName).toLowerCase();
    switch (ext) {
        case '.png':
            return 'image/png';
        case '.jpg':
        case '.jpeg':
            return 'image/jpeg';
        case '.webp':
            return 'image/webp';
        case '.gif':
            return 'image/gif';
        case '.pdf':
            return 'application/pdf';
        case '.mp3':
            return 'audio/mpeg';
        case '.ogg':
        case '.opus':
            return 'audio/ogg';
        case '.mp4':
            return 'video/mp4';
        default:
            return 'application/octet-stream';
    }
}

async function resolveOutboundMediaBytes(
    mediaUrl: string,
    mediaReadFile?: (filePath: string) => Promise<Buffer>,
): Promise<{ readonly bytes: Uint8Array; readonly fileName: string; readonly mediaType: string }> {
    if (/^https?:\/\//i.test(mediaUrl)) {
        const res = await fetch(mediaUrl);
        if (!res.ok) {
            throw new Error(`Failed to fetch outbound media (${res.status})`);
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        const urlPath = new URL(mediaUrl).pathname;
        const fileName = path.basename(urlPath) || 'attachment.bin';
        const mediaType = res.headers.get('content-type')?.split(';')[0]?.trim() || guessMediaTypeFromName(fileName);
        return { bytes, fileName, mediaType };
    }

    const filePath = mediaUrl.startsWith('file://') ? new URL(mediaUrl).pathname : mediaUrl;
    const buf = mediaReadFile ? await mediaReadFile(filePath) : fs.readFileSync(filePath);
    const fileName = path.basename(filePath) || 'attachment.bin';
    return {
        bytes: new Uint8Array(buf),
        fileName,
        mediaType: guessMediaTypeFromName(fileName),
    };
}

export const threemaCorePlugin: ChannelPlugin<ResolvedThreemaCoreAccount, ThreemaCoreProbeResult> = {
    id: 'dreimal',
    meta: {
        id: 'dreimal',
        label: 'Dreimal (Threema 2.0)',
        selectionLabel: 'Threema 2.0 (Dreimal)',
        docsPath: '/channels/dreimal',
        blurb: 'Self-hosted Threema 2.0 Multi-Device via isolated local Dreimal daemons (assist + dedicated bot profiles).',
    },
    capabilities: {
        chatTypes: ['direct', 'group'],
        media: true,
        reply: true,
        reactions: false,
        edit: false,
        unsend: false,
    },
    reload: {
        configPrefixes: ['channels.dreimal'],
    },
    config: {
        listAccountIds: (cfg: OpenClawConfig) => listThreemaCoreAccountIds(cfg as Record<string, unknown>),
        resolveAccount: (cfg: OpenClawConfig, accountId?: string | null) =>
            resolveThreemaCoreAccount(cfg as Record<string, unknown>, accountId),
        defaultAccountId: (cfg: OpenClawConfig) => resolveDefaultThreemaCoreAccountId(cfg as Record<string, unknown>),
        isEnabled: (account: ResolvedThreemaCoreAccount) => account.enabled,
        isConfigured: (account: ResolvedThreemaCoreAccount) => account.configured,
        unconfiguredReason: () => 'Set channels.dreimal.baseUrl and tokenFile (or token)',
        describeAccount: (account: ResolvedThreemaCoreAccount) => ({
            accountId: account.accountId,
            name: account.name,
            enabled: account.enabled,
            configured: account.configured,
            baseUrl: account.baseUrl,
            mode: account.mode,
        }),
    },
    status: {
        probeAccount: async ({ account, timeoutMs }) => {
            if (!account.configured) {
                return { ok: false, error: 'Account not configured (missing baseUrl or token)' };
            }
            try {
                const client = new ThreemaCoreClient(account.baseUrl, account.token);
                const health = await client.getHealth(timeoutMs || 5_000);
                if (!health.ready || !health.pinsLoaded) {
                    return {
                        ok: false,
                        error: `dreimal not ready (state=${health.state}, pinsLoaded=${health.pinsLoaded})`,
                        health,
                    };
                }
                return { ok: true, health };
            } catch (err) {
                return {
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                };
            }
        },
        buildAccountSnapshot: ({ account, runtime, probe }) => ({
            accountId: account.accountId,
            name: account.name,
            enabled: account.enabled,
            configured: account.configured,
            running: runtime?.running ?? false,
            connected: probe?.ok ?? runtime?.connected ?? false,
            lastError: probe?.error ?? runtime?.lastError ?? null,
        }),
    },
    outbound: {
        deliveryMode: 'direct',
        textChunkLimit: 3500,
        chunker: (text: string, limit: number) => chunkThreemaText(text, limit),
        chunkerMode: 'markdown',
        sendText: async (ctx) => {
            const account = resolveThreemaCoreAccount(ctx.cfg as Record<string, unknown>, ctx.accountId);
            if (!account.configured) {
                throw new Error(`dreimal account "${account.accountId}" is not configured`);
            }
            const chatId = normalizeThreemaTarget(ctx.to);
            if (!isCanonicalThreemaChatId(chatId)) {
                throw new Error(`Invalid Threema target chatId: "${ctx.to}"`);
            }
            const formatted = markdownToThreema(ctx.text, { mode: account.formatting });
            const client = new ThreemaCoreClient(account.baseUrl, account.token);
            const result = await client.sendText(chatId, {
                text: formatted || ctx.text,
                quoteMessageId: ctx.replyToId ?? undefined,
                idempotencyKey: buildIdempotencyKey(ctx),
                signal: ctx.signal,
            });
            return {
                channel: 'dreimal',
                messageId: result.threemaMessageId,
                timestamp: Date.now(),
            };
        },
        sendMedia: async (ctx) => {
            const account = resolveThreemaCoreAccount(ctx.cfg as Record<string, unknown>, ctx.accountId);
            if (!account.configured) {
                throw new Error(`dreimal account "${account.accountId}" is not configured`);
            }
            const chatId = normalizeThreemaTarget(ctx.to);
            if (!isCanonicalThreemaChatId(chatId)) {
                throw new Error(`Invalid Threema target chatId: "${ctx.to}"`);
            }
            const media = await resolveOutboundMediaBytes(ctx.mediaUrl ?? '', ctx.mediaReadFile);
            const caption = ctx.text ? markdownToThreema(ctx.text, { mode: account.formatting }) : undefined;
            const client = new ThreemaCoreClient(account.baseUrl, account.token);
            const result = await client.sendFile(chatId, {
                bytes: media.bytes,
                fileName: media.fileName,
                mediaType: media.mediaType,
                caption,
                sendAsFile: Boolean(ctx.forceDocument) || !media.mediaType.startsWith('image/'),
                idempotencyKey: buildIdempotencyKey(ctx),
                signal: ctx.signal,
            });
            return {
                channel: 'dreimal',
                messageId: result.threemaMessageId,
                timestamp: Date.now(),
            };
        },
    },
    gateway: {
        startAccount: async (ctx) => {
            const { account, cfg, abortSignal, log, setStatus } = ctx;
            if (!account.configured) {
                log?.warn?.(`[dreimal:${account.accountId}] Skipping start — account not configured`);
                return;
            }

            const client = new ThreemaCoreClient(account.baseUrl, account.token);
            let cursorSeq = 0;

            try {
                const health = await client.getHealth(8_000);
                // Start strictly from live tail so historical backlog is never replayed as fresh turns
                cursorSeq = health.lastEventSeq;
                log?.info?.(
                    `[dreimal:${account.accountId}] Connected to profile=${health.profile} scope=${health.scope} mode=${account.mode} tailSeq=${cursorSeq}`,
                );
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                log?.warn?.(`[dreimal:${account.accountId}] Initial health check failed: ${msg}`);
            }

            const seenMessageIds = new Set<string>();
            const handleInboundEvent = async (ev: ThreemaCoreEvent): Promise<void> => {
                if (ev.seq > cursorSeq) {
                    cursorSeq = ev.seq;
                }
                if (ev.type !== 'message.received' || !ev.chatId) {
                    return;
                }

                const chatId = ev.chatId;
                const isGroup = chatId.startsWith('group:');
                const eventMsgId = typeof ev.payload.messageId === 'string' ? ev.payload.messageId : undefined;
                if (eventMsgId && seenMessageIds.has(`${chatId}:${eventMsgId}`)) {
                    return;
                }

                // Fetch latest messages to get authoritative text + sender identity
                const recent = await client.getMessages(chatId, { limit: 10 });
                const targetMsg =
                    (eventMsgId ? recent.find((m) => m.id === eventMsgId) : undefined) ??
                    [...recent].reverse().find((m) => m.direction === 'inbound' && m.kind === 'regular');

                if (!targetMsg || targetMsg.direction !== 'inbound' || targetMsg.kind !== 'regular') {
                    return;
                }
                const dedupeKey = `${chatId}:${targetMsg.id}`;
                if (seenMessageIds.has(dedupeKey)) {
                    return;
                }
                seenMessageIds.add(dedupeKey);
                if (seenMessageIds.size > 2000) {
                    const oldest = seenMessageIds.values().next().value;
                    if (oldest) seenMessageIds.delete(oldest);
                }

                const rawText = (targetMsg.text ?? '').trim();
                const fileNote = targetMsg.file ? `[Anhang: ${targetMsg.file.name} (${targetMsg.file.mediaType})]` : '';
                const body = [rawText, fileNote].filter(Boolean).join('\n').trim();
                if (!body) {
                    return;
                }

                const decision = evaluateInboundAccess(account, {
                    chatId,
                    isGroup,
                    senderIdentity: targetMsg.sender.identity,
                    text: body,
                });
                if (!decision.allowed) {
                    log?.debug?.(
                        `[dreimal:${account.accountId}] Dropped inbound chatId=${chatId} reason=${decision.reason}`,
                    );
                    return;
                }

                if (account.markReadOnInbound) {
                    void client.markRead(chatId).catch(() => undefined);
                }

                const runtime = getThreemaCoreRuntime();
                const route = runtime.channel.routing.resolveAgentRoute({
                    cfg,
                    channel: 'dreimal',
                    accountId: account.accountId,
                    peer: {
                        kind: isGroup ? 'group' : 'direct',
                        id: chatId,
                    },
                });

                const senderLabel = targetMsg.sender.name || targetMsg.sender.identity || chatId;
                const finalized = runtime.channel.reply.finalizeInboundContext({
                    Body: body,
                    RawBody: body,
                    CommandBody: body,
                    From: `dreimal:${targetMsg.sender.identity ?? chatId}`,
                    To: `dreimal:${chatId}`,
                    SessionKey: route.sessionKey,
                    AccountId: route.accountId,
                    ChatType: isGroup ? 'group' : 'direct',
                    ConversationLabel: chatId,
                    SenderName: senderLabel,
                    SenderId: targetMsg.sender.identity ?? chatId,
                    Provider: 'dreimal',
                    Surface: 'dreimal',
                    MessageSid: targetMsg.id,
                    OriginatingChannel: 'dreimal',
                    OriginatingTo: chatId,
                });

                let partIndex = 0;
                await runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
                    ctx: finalized,
                    cfg,
                    dispatcherOptions: {
                        deliver: async (payload: { text?: string; mediaUrl?: string }) => {
                            const formatted = payload.text
                                ? markdownToThreema(payload.text, { mode: account.formatting })
                                : '';
                            if (payload.mediaUrl) {
                                const media = await resolveOutboundMediaBytes(payload.mediaUrl);
                                await client.sendFile(chatId, {
                                    bytes: media.bytes,
                                    fileName: media.fileName,
                                    mediaType: media.mediaType,
                                    caption: formatted || undefined,
                                    sendAsFile: !media.mediaType.startsWith('image/'),
                                    idempotencyKey: `oc-reply:${targetMsg.id}:${partIndex++}`,
                                });
                                return;
                            }
                            if (!formatted) return;
                            for (const chunk of chunkThreemaText(formatted, account.textChunkLimit)) {
                                await client.sendText(chatId, {
                                    text: chunk,
                                    idempotencyKey: `oc-reply:${targetMsg.id}:${partIndex++}`,
                                });
                            }
                        },
                        onError: (err: unknown) => {
                            log?.error?.(
                                `[dreimal:${account.accountId}] Reply delivery error for ${chatId}: ${
                                    err instanceof Error ? err.message : String(err)
                                }`,
                            );
                        },
                    },
                });
            };

            // Persistent reconnecting WS loop bounded by abortSignal
            let retryMs = 1_000;
            while (!abortSignal.aborted) {
                await new Promise<void>((resolve) => {
                    let settled = false;
                    const finish = () => {
                        if (!settled) {
                            settled = true;
                            resolve();
                        }
                    };

                    const stream = client.openEventStream({
                        afterSeq: cursorSeq,
                        onOpen: () => {
                            retryMs = 1_000;
                            setStatus({
                                accountId: account.accountId,
                                running: true,
                                connected: true,
                                lastError: null,
                            });
                        },
                        onEvent: (ev) => {
                            void handleInboundEvent(ev).catch((err) => {
                                log?.error?.(
                                    `[dreimal:${account.accountId}] Failed handling event seq=${ev.seq}: ${
                                        err instanceof Error ? err.message : String(err)
                                    }`,
                                );
                            });
                        },
                        onClose: (code, reason) => {
                            setStatus({
                                accountId: account.accountId,
                                running: !abortSignal.aborted,
                                connected: false,
                                lastError: abortSignal.aborted ? null : `WS closed (${code} ${reason || ''})`.trim(),
                            });
                            finish();
                        },
                        onError: (err) => {
                            log?.warn?.(
                                `[dreimal:${account.accountId}] Event stream error: ${
                                    err instanceof Error ? err.message : String(err)
                                }`,
                            );
                        },
                    });

                    const onAbort = () => {
                        stream.close();
                        finish();
                    };
                    if (abortSignal.aborted) {
                        onAbort();
                    } else {
                        abortSignal.addEventListener('abort', onAbort, { once: true });
                    }
                });

                if (abortSignal.aborted) break;
                await new Promise<void>((r) => {
                    const t = setTimeout(r, retryMs);
                    abortSignal.addEventListener(
                        'abort',
                        () => {
                            clearTimeout(t);
                            r();
                        },
                        { once: true },
                    );
                });
                retryMs = Math.min(30_000, retryMs * 2);
            }

            setStatus({
                accountId: account.accountId,
                running: false,
                connected: false,
                lastError: null,
            });
        },
    },
};
