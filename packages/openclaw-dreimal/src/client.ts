import { randomUUID } from 'node:crypto';

export interface ThreemaCoreHealth {
    readonly profile: string;
    readonly displayName: string;
    readonly profileKind: 'personal' | 'bot';
    readonly scope: 'webgui' | 'assist' | 'bot';
    readonly state: string;
    readonly connected: boolean;
    readonly ready: boolean;
    readonly pinsLoaded: boolean;
    readonly pinCount: number;
    readonly identity?: string;
    readonly lastEventSeq: number;
    readonly uptimeMs: number;
}

export interface ThreemaCoreLastMessage {
    readonly kind: 'text' | 'file' | 'poll' | 'deleted' | 'status';
    readonly text?: string;
    readonly fileType?: string;
    readonly fileName?: string;
    readonly renderingType?: 'regular' | 'sticker';
    readonly pollTitle?: string;
    readonly statusType?: string;
}

export interface ThreemaCoreConversation {
    readonly chatId: string;
    readonly type: 'contact' | 'group' | 'distribution-list';
    readonly identity?: string;
    readonly displayName: string;
    readonly unreadCount: number;
    readonly totalMessageCount: number;
    readonly pinned: boolean;
    readonly archived: boolean;
    readonly lastMessagePreview?: string;
    readonly lastMessage?: ThreemaCoreLastMessage;
    readonly lastMessageDirection?: 'inbound' | 'outbound' | 'status';
    readonly lastMessageStatus?: 'pending' | 'sent' | 'delivered' | 'read' | 'error';
    readonly lastActivityAt?: string;
}

export interface ThreemaCoreMessage {
    readonly id: string;
    readonly chatId: string;
    readonly ordinal: number;
    readonly kind: 'regular' | 'status' | 'deleted';
    readonly direction: 'inbound' | 'outbound' | 'status';
    readonly sender: {
        readonly type: 'self' | 'contact' | 'system';
        readonly identity?: string;
        readonly name: string;
    };
    readonly text?: string;
    readonly status: {
        readonly createdAt: string;
        readonly receivedAt?: string;
        readonly sentAt?: string;
        readonly deliveredAt?: string;
        readonly readAt?: string;
    };
    readonly file?: {
        readonly type: 'audio' | 'file' | 'image' | 'video';
        readonly name: string;
        readonly mediaType: string;
        readonly sizeInBytes: number;
    };
}

export interface ThreemaCoreEvent {
    readonly seq: number;
    readonly type: string;
    readonly chatId: string | null;
    readonly payload: Record<string, unknown>;
    readonly createdAtMs: number;
}

export interface SendMessageResult {
    readonly status: 'acked';
    readonly replayed: boolean;
    readonly chatId: string;
    readonly idempotencyKey: string;
    readonly threemaMessageId: string;
    readonly eventSeq?: number;
}

export class ThreemaCoreHttpError extends Error {
    public readonly status: number;
    public readonly code: string;

    public constructor(status: number, code: string, message: string) {
        super(`${code} (${status}): ${message}`);
        this.name = 'ThreemaCoreHttpError';
        this.status = status;
        this.code = code;
    }
}

export class ThreemaCoreClient {
    private readonly _baseUrl: string;
    private readonly _token: string;

    public constructor(baseUrl: string, token: string) {
        this._baseUrl = baseUrl.replace(/\/+$/, '');
        this._token = token;
    }

    private async _requestJson<T>(
        pathname: string,
        options: {
            readonly method?: string;
            readonly body?: unknown;
            readonly headers?: Record<string, string>;
            readonly timeoutMs?: number;
            readonly signal?: AbortSignal;
        } = {},
    ): Promise<T> {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
        const onParentAbort = () => controller.abort();
        options.signal?.addEventListener('abort', onParentAbort, { once: true });

        try {
            const res = await fetch(`${this._baseUrl}${pathname}`, {
                method: options.method ?? 'GET',
                signal: controller.signal,
                headers: {
                    authorization: `Bearer ${this._token}`,
                    ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
                    ...(options.headers ?? {}),
                },
                ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
            });

            const text = await res.text();
            let parsed: Record<string, unknown> = {};
            if (text) {
                try {
                    parsed = JSON.parse(text) as Record<string, unknown>;
                } catch {
                    parsed = { message: text };
                }
            }

            if (!res.ok) {
                const errObj = (parsed.error ?? {}) as { code?: string; message?: string };
                throw new ThreemaCoreHttpError(
                    res.status,
                    errObj.code ?? 'HTTP_ERROR',
                    errObj.message ?? res.statusText ?? 'Request failed',
                );
            }
            return parsed as T;
        } finally {
            clearTimeout(timeout);
            options.signal?.removeEventListener('abort', onParentAbort);
        }
    }

    public async getHealth(timeoutMs: number = 5_000): Promise<ThreemaCoreHealth> {
        return await this._requestJson<ThreemaCoreHealth>('/v1/health', { timeoutMs });
    }

    public async listConversations(): Promise<ThreemaCoreConversation[]> {
        const res = await this._requestJson<{ conversations: ThreemaCoreConversation[] }>('/v1/conversations');
        return res.conversations ?? [];
    }

    public async getMessages(
        chatId: string,
        opts: { readonly limit?: number; readonly before?: string } = {},
    ): Promise<ThreemaCoreMessage[]> {
        const qs = new URLSearchParams();
        if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
        if (opts.before !== undefined) qs.set('before', opts.before);
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const res = await this._requestJson<{ messages: ThreemaCoreMessage[] }>(
            `/v1/conversations/${encodeURIComponent(chatId)}/messages${suffix}`,
        );
        return res.messages ?? [];
    }

    public async sendText(
        chatId: string,
        input: {
            readonly text: string;
            readonly quoteMessageId?: string;
            readonly approvalToken?: string;
            readonly idempotencyKey?: string;
            readonly signal?: AbortSignal;
        },
    ): Promise<SendMessageResult> {
        const idemKey = input.idempotencyKey?.trim() || `oc-${randomUUID()}`;
        return await this._requestJson<SendMessageResult>(
            `/v1/conversations/${encodeURIComponent(chatId)}/messages`,
            {
                method: 'POST',
                headers: { 'idempotency-key': idemKey },
                body: {
                    type: 'text',
                    text: input.text,
                    ...(input.quoteMessageId ? { quoteMessageId: input.quoteMessageId } : {}),
                    ...(input.approvalToken ? { approvalToken: input.approvalToken } : {}),
                },
                timeoutMs: 25_000,
                signal: input.signal,
            },
        );
    }

    public async sendFile(
        chatId: string,
        input: {
            readonly bytes: Uint8Array;
            readonly fileName: string;
            readonly mediaType: string;
            readonly caption?: string;
            readonly sendAsFile?: boolean;
            readonly approvalToken?: string;
            readonly idempotencyKey?: string;
            readonly signal?: AbortSignal;
        },
    ): Promise<SendMessageResult> {
        const idemKey = input.idempotencyKey?.trim() || `oc-file-${randomUUID()}`;
        return await this._requestJson<SendMessageResult>(
            `/v1/conversations/${encodeURIComponent(chatId)}/files`,
            {
                method: 'POST',
                headers: { 'idempotency-key': idemKey },
                body: {
                    fileName: input.fileName,
                    mediaType: input.mediaType,
                    dataBase64: Buffer.from(input.bytes).toString('base64'),
                    ...(input.caption ? { caption: input.caption } : {}),
                    sendAsFile: Boolean(input.sendAsFile),
                    ...(input.approvalToken ? { approvalToken: input.approvalToken } : {}),
                },
                timeoutMs: 45_000,
                signal: input.signal,
            },
        );
    }

    public async markRead(chatId: string): Promise<void> {
        await this._requestJson(`/v1/conversations/${encodeURIComponent(chatId)}/read`, { method: 'POST' });
    }

    public async getMedia(
        chatId: string,
        messageId: string,
    ): Promise<{ readonly bytes: Uint8Array; readonly mediaType: string } | null> {
        const res = await fetch(
            `${this._baseUrl}/v1/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/media`,
            {
                headers: { authorization: `Bearer ${this._token}` },
            },
        );
        if (res.status === 404) return null;
        if (!res.ok) {
            throw new ThreemaCoreHttpError(res.status, 'MEDIA_FETCH_FAILED', res.statusText);
        }
        return {
            bytes: new Uint8Array(await res.arrayBuffer()),
            mediaType: res.headers.get('content-type') || 'application/octet-stream',
        };
    }

    /**
     * Connects to Dreimal's /v1/events WebSocket using the native Node 24 WebSocket
     * and the documented Sec-WebSocket-Protocol bearer subprotocol (zero external deps).
     */
    public openEventStream(opts: {
        readonly afterSeq: number;
        readonly onEvent: (ev: ThreemaCoreEvent) => void;
        readonly onOpen?: () => void;
        readonly onClose?: (code: number, reason: string) => void;
        readonly onError?: (err: unknown) => void;
    }): { close: () => void } {
        const wsBase = this._baseUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
        const url = `${wsBase}/v1/events?afterSeq=${Math.max(0, Math.floor(opts.afterSeq))}`;
        const ws = new WebSocket(url, ['dreimal.v1', `bearer.${this._token}`]);

        ws.addEventListener('open', () => opts.onOpen?.());
        ws.addEventListener('message', (msgEv) => {
            try {
                const raw = typeof msgEv.data === 'string' ? msgEv.data : String(msgEv.data);
                const parsed = JSON.parse(raw) as ThreemaCoreEvent;
                if (typeof parsed.seq === 'number' && typeof parsed.type === 'string') {
                    opts.onEvent(parsed);
                }
            } catch (err) {
                opts.onError?.(err);
            }
        });
        ws.addEventListener('close', (ev) => opts.onClose?.(ev.code, ev.reason));
        ws.addEventListener('error', (ev) => opts.onError?.(ev));

        return {
            close: () => {
                try {
                    ws.close(1000, 'client_shutdown');
                } catch {
                    // ignore
                }
            },
        };
    }
}
