import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';

import type { ProviderCircuitBreaker } from './circuit-breaker.ts';
import type { SttRegistry } from './registry.ts';
import { cleanTranscript } from './transcript-cleanup.ts';
import { STT_AUDIO_CONTRACT, type SttProvider, type SttSession, type TranscriptCleanupMode } from './types.ts';

export interface DictationRelayOptions {
    readonly registry: SttRegistry;
    /** Max concurrent dictation sessions daemon-wide (default: 2 = 1 active + 1 draining). */
    readonly maxConcurrentSessions?: number;
    /** Hard upper bound per recording session in ms (default: 5 min). */
    readonly maxSessionDurationMs?: number;
    /** Upstream connect timeout in ms (default: 10 s). */
    readonly connectTimeoutMs?: number;
    /** Final lossless drain timeout after client stop in ms (default: 5 s). */
    readonly drainTimeoutMs?: number;
    /** Maximum single binary PCM16 frame size in bytes (default: 64 KiB). */
    readonly maxAudioFrameBytes?: number;
    readonly logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

type SessionPhase = 'connecting' | 'recording' | 'draining' | 'closed';

interface ActiveRelaySession {
    readonly id: string;
    readonly ws: WebSocket;
    readonly provider: SttProvider;
    readonly breaker: ProviderCircuitBreaker;
    readonly isCircuitProbe: boolean;
    readonly connectAbort: AbortController;
    readonly drainAbort: AbortController;
    stt: SttSession | null;
    phase: SessionPhase;
    hasEmittedText: boolean;
    maxDurationTimer: ReturnType<typeof setTimeout> | null;
    drainTimer: ReturnType<typeof setTimeout> | null;
}

const MAX_CONTROL_JSON_BYTES = 8 * 1024;

function sendJsonFrame(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
        ws.send(JSON.stringify(payload));
    } catch {
        // socket already closing
    }
}

/**
 * Bounded, fail-closed WebSocket relay between the WebGUI and configured STT providers.
 *
 * Session lifecycle state transitions:
 *   (start) -> connecting -> (provider ready) -> recording -> (stop) -> draining -> closed
 * Any error, cancel, timeout, or client WS disconnect tears down the upstream provider
 * socket and releases the capacity slot + circuit breaker probe atomically.
 */
export class DictationRelay {
    private readonly _registry: SttRegistry;
    private readonly _maxConcurrent: number;
    private readonly _maxSessionDurationMs: number;
    private readonly _connectTimeoutMs: number;
    private readonly _drainTimeoutMs: number;
    private readonly _maxAudioFrameBytes: number;
    private readonly _log: Pick<Console, 'info' | 'warn' | 'error'>;
    private readonly _sessions = new Set<ActiveRelaySession>();

    public constructor(options: DictationRelayOptions) {
        this._registry = options.registry;
        this._maxConcurrent = Math.max(1, options.maxConcurrentSessions ?? 2);
        this._maxSessionDurationMs = Math.max(5_000, options.maxSessionDurationMs ?? 5 * 60 * 1000);
        this._connectTimeoutMs = Math.max(500, options.connectTimeoutMs ?? 10_000);
        this._drainTimeoutMs = Math.max(250, options.drainTimeoutMs ?? 5_000);
        this._maxAudioFrameBytes = Math.max(1024, options.maxAudioFrameBytes ?? 64 * 1024);
        this._log = options.logger ?? console;
    }

    public get activeSessionCount(): number {
        return this._sessions.size;
    }

    public getStatus() {
        return {
            ...this._registry.getStatus(),
            audio: STT_AUDIO_CONTRACT,
            activeSessions: this._sessions.size,
            maxConcurrentSessions: this._maxConcurrent,
        };
    }

    public attachClient(ws: WebSocket): void {
        let session: ActiveRelaySession | null = null;

        const cleanupClient = () => {
            if (session && session.phase !== 'closed') {
                this._closeSession(session, 'cancelled', false);
            }
            session = null;
        };

        ws.on('close', cleanupClient);
        ws.on('error', cleanupClient);

        ws.on('message', (data, isBinary) => {
            if (isBinary) {
                const buf = Buffer.isBuffer(data)
                    ? data
                    : Array.isArray(data)
                      ? Buffer.concat(data)
                      : Buffer.from(data as ArrayBuffer);

                if (!session) {
                    sendJsonFrame(ws, {
                        type: 'error',
                        code: 'NO_ACTIVE_SESSION',
                        message: 'Send a start frame before streaming audio',
                        preservesText: false,
                    });
                    ws.close(1008, 'protocol_error');
                    return;
                }
                if (session.phase === 'draining' || session.phase === 'closed') {
                    // Trailing AudioWorklet frames racing with Stop are benign; drop cleanly.
                    return;
                }
                if (session.phase !== 'recording') {
                    return;
                }
                if (buf.length > this._maxAudioFrameBytes) {
                    this._failSession(
                        session,
                        'AUDIO_FRAME_TOO_LARGE',
                        `Audio frame (${buf.length} bytes) exceeds ${this._maxAudioFrameBytes} byte limit`,
                        false,
                    );
                    return;
                }
                if ((buf.length & 1) !== 0) {
                    this._failSession(
                        session,
                        'INVALID_PCM16_FRAME',
                        'PCM16 audio frame length must be an even number of bytes',
                        false,
                    );
                    return;
                }
                try {
                    session.stt?.pushPcm16(buf);
                } catch (err) {
                    const msg = err instanceof Error ? err.message : 'Failed to push audio frame';
                    this._failSession(session, 'PROVIDER_AUDIO_ERROR', msg, true);
                }
                return;
            }

            // Text control frame
            const rawText = typeof data === 'string' ? data : data.toString('utf8');
            if (Buffer.byteLength(rawText, 'utf8') > MAX_CONTROL_JSON_BYTES) {
                sendJsonFrame(ws, {
                    type: 'error',
                    code: 'CONTROL_FRAME_TOO_LARGE',
                    message: 'Control frame exceeds 8 KiB limit',
                    preservesText: false,
                });
                ws.close(1009, 'frame_too_large');
                return;
            }

            let parsed: Record<string, unknown>;
            try {
                const candidate: unknown = JSON.parse(rawText);
                if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
                    throw new Error('Control message must be a JSON object');
                }
                parsed = candidate as Record<string, unknown>;
            } catch {
                sendJsonFrame(ws, {
                    type: 'error',
                    code: 'INVALID_JSON',
                    message: 'Invalid JSON control frame',
                    preservesText: false,
                });
                ws.close(1008, 'invalid_json');
                return;
            }

            const msgType = typeof parsed.type === 'string' ? parsed.type : '';
            if (msgType === 'start') {
                if (session !== null) {
                    sendJsonFrame(ws, {
                        type: 'error',
                        sessionId: session.id,
                        code: 'SESSION_ALREADY_STARTED',
                        message: 'Dictation session already started on this connection',
                        preservesText: session.hasEmittedText,
                    });
                    return;
                }
                const requestedProvider = typeof parsed.provider === 'string' ? parsed.provider : undefined;
                const requestedLanguage = typeof parsed.language === 'string' ? parsed.language : undefined;
                const requestedCleanup: TranscriptCleanupMode | undefined =
                    parsed.cleanup === 'clean' || parsed.cleanup === 'verbatim' ? parsed.cleanup : undefined;
                session = this._startSession(ws, requestedProvider, requestedLanguage, requestedCleanup);
                return;
            }

            if (msgType === 'stop') {
                if (session && (session.phase === 'connecting' || session.phase === 'recording')) {
                    this._beginDrain(session);
                }
                return;
            }

            if (msgType === 'cancel') {
                if (session && session.phase !== 'closed') {
                    this._closeSession(session, 'cancelled', true);
                }
                return;
            }

            sendJsonFrame(ws, {
                type: 'error',
                ...(session ? { sessionId: session.id } : {}),
                code: 'UNKNOWN_CONTROL_TYPE',
                message: `Unknown dictation control type: ${msgType || '(empty)'}`,
                preservesText: session?.hasEmittedText ?? false,
            });
        });
    }

    public closeAll(): void {
        for (const session of [...this._sessions]) {
            this._closeSession(session, 'cancelled', true);
        }
    }

    private _startSession(
        ws: WebSocket,
        requestedProvider?: string,
        requestedLanguage?: string,
        requestedCleanup?: TranscriptCleanupMode,
    ): ActiveRelaySession | null {
        if (this._sessions.size >= this._maxConcurrent) {
            sendJsonFrame(ws, {
                type: 'error',
                code: 'DICTATION_CAPACITY_EXCEEDED',
                message: 'Zu viele gleichzeitige Diktat-Sitzungen aktiv — bitte kurz warten.',
                preservesText: false,
            });
            ws.close(4029, 'capacity_exceeded');
            return null;
        }

        const resolved = this._registry.resolveProvider(requestedProvider);
        if (!resolved) {
            sendJsonFrame(ws, {
                type: 'error',
                code: 'DICTATION_NOT_CONFIGURED',
                message: 'Spracherkennung ist auf dem Server nicht konfiguriert.',
                preservesText: false,
            });
            ws.close(4004, 'not_configured');
            return null;
        }

        const { provider, breaker } = resolved;
        let isConfigured = false;
        try {
            isConfigured = provider.isConfigured();
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'STT key configuration error';
            this._log.error(`[stt] Provider ${provider.id} config check failed: ${msg}`);
            sendJsonFrame(ws, {
                type: 'error',
                code: 'PROVIDER_MISCONFIGURED',
                message: 'STT-Konfiguration auf dem Server fehlerhaft (Dateirechte/Key prüfen).',
                preservesText: false,
            });
            ws.close(4005, 'misconfigured');
            return null;
        }

        if (!isConfigured) {
            sendJsonFrame(ws, {
                type: 'error',
                code: 'PROVIDER_KEY_MISSING',
                message: `API-Key für ${provider.label} fehlt noch auf dem Server.`,
                preservesText: false,
            });
            ws.close(4004, 'key_missing');
            return null;
        }

        const admission = breaker.tryAcquire();
        if (!admission.allowed) {
            const secs = Math.max(1, Math.ceil(admission.retryAfterMs / 1000));
            sendJsonFrame(ws, {
                type: 'error',
                code: 'PROVIDER_CIRCUIT_OPEN',
                message: `${provider.label} ist nach wiederholten Fehlern kurz pausiert (erneuter Versuch in ~${secs}s).`,
                preservesText: false,
            });
            ws.close(4053, 'circuit_open');
            return null;
        }

        const session: ActiveRelaySession = {
            id: randomUUID(),
            ws,
            provider,
            breaker,
            isCircuitProbe: admission.isProbe,
            connectAbort: new AbortController(),
            drainAbort: new AbortController(),
            stt: null,
            phase: 'connecting',
            hasEmittedText: false,
            maxDurationTimer: null,
            drainTimer: null,
        };
        this._sessions.add(session);

        session.maxDurationTimer = setTimeout(() => {
            if (session.phase === 'recording') {
                this._beginDrain(session);
            } else if (session.phase === 'connecting') {
                this._failSession(session, 'SESSION_TIMEOUT', 'Diktat-Zeitlimit erreicht.', false);
            }
        }, this._maxSessionDurationMs);
        session.maxDurationTimer.unref?.();

        const effectiveCleanup: TranscriptCleanupMode = requestedCleanup ?? this._registry.defaultCleanup;
        const effectiveLanguage = requestedLanguage ?? this._registry.defaultLanguage;

        const stt = provider.createSession({
            language: requestedLanguage,
            cleanup: effectiveCleanup,
            callbacks: {
                onReady: () => {
                    if (session.phase !== 'connecting') return;
                    session.phase = 'recording';
                    breaker.recordSuccess();
                    sendJsonFrame(ws, {
                        type: 'ready',
                        sessionId: session.id,
                        provider: provider.id,
                        label: provider.label,
                        mode: provider.mode,
                        cleanup: effectiveCleanup,
                        audio: STT_AUDIO_CONTRACT,
                    });
                },
                onPartial: (text) => {
                    if (session.phase !== 'recording' && session.phase !== 'draining') return;
                    const cleaned = cleanTranscript(text, { mode: effectiveCleanup, language: effectiveLanguage });
                    if (cleaned.length > 0) {
                        session.hasEmittedText = true;
                    }
                    sendJsonFrame(ws, {
                        type: 'partial',
                        sessionId: session.id,
                        text: cleaned,
                    });
                },
                onTranscript: (text) => {
                    if (session.phase !== 'recording' && session.phase !== 'draining') return;
                    const cleaned = cleanTranscript(text, { mode: effectiveCleanup, language: effectiveLanguage });
                    if (cleaned.length === 0) {
                        return;
                    }
                    session.hasEmittedText = true;
                    sendJsonFrame(ws, {
                        type: 'transcript',
                        sessionId: session.id,
                        text: cleaned,
                        final: true,
                    });
                },
                onError: (err) => {
                    if (session.phase === 'closed') return;
                    this._failSession(session, 'PROVIDER_ERROR', err.message, true);
                },
                onClose: () => {
                    if (session.phase === 'closed') return;
                    if (session.phase === 'draining') {
                        this._closeSession(session, 'completed', true);
                    } else {
                        this._failSession(
                            session,
                            'PROVIDER_CLOSED',
                            `${provider.label} hat die Verbindung unerwartet beendet.`,
                            true,
                        );
                    }
                },
            },
        });
        session.stt = stt;

        const connectTimeout = setTimeout(() => {
            if (session.phase === 'connecting') {
                session.connectAbort.abort();
            }
        }, this._connectTimeoutMs);
        connectTimeout.unref?.();

        void stt
            .connect(session.connectAbort.signal)
            .catch((err: unknown) => {
                if (session.phase === 'closed') return;
                const msg = err instanceof Error ? err.message : String(err);
                this._failSession(session, 'PROVIDER_CONNECT_FAILED', msg, true);
            })
            .finally(() => {
                clearTimeout(connectTimeout);
            });

        return session;
    }

    private _beginDrain(session: ActiveRelaySession): void {
        if (session.phase === 'draining' || session.phase === 'closed') return;

        // If client stopped before upstream handshake even completed, cancel cleanly.
        if (session.phase === 'connecting') {
            this._closeSession(session, 'completed', true);
            return;
        }

        session.phase = 'draining';
        if (session.maxDurationTimer) {
            clearTimeout(session.maxDurationTimer);
            session.maxDurationTimer = null;
        }

        session.drainTimer = setTimeout(() => {
            if (session.phase !== 'draining') return;
            session.drainAbort.abort();
            this._closeSession(session, 'timeout', true);
        }, this._drainTimeoutMs);
        session.drainTimer.unref?.();

        void session.stt
            ?.finish(session.drainAbort.signal)
            .then(() => {
                if (session.phase === 'draining') {
                    this._closeSession(session, 'completed', true);
                }
            })
            .catch((err: unknown) => {
                if (session.phase === 'closed') return;
                const msg = err instanceof Error ? err.message : String(err);
                this._failSession(session, 'DRAIN_FAILED', msg, true);
            });
    }

    private _failSession(
        session: ActiveRelaySession,
        code: string,
        message: string,
        countsAsProviderFailure: boolean,
    ): void {
        if (session.phase === 'closed') return;
        const preservesText = session.hasEmittedText;
        if (countsAsProviderFailure) {
            session.breaker.recordFailure();
        } else if (session.phase === 'connecting' && session.isCircuitProbe) {
            session.breaker.releaseProbe();
        }
        sendJsonFrame(session.ws, {
            type: 'error',
            sessionId: session.id,
            code,
            message,
            preservesText,
        });
        this._closeSession(session, 'error', true);
    }

    private _closeSession(
        session: ActiveRelaySession,
        reason: 'completed' | 'cancelled' | 'error' | 'timeout',
        notifyClient: boolean,
    ): void {
        if (session.phase === 'closed') return;
        const wasConnecting = session.phase === 'connecting';
        session.phase = 'closed';
        this._sessions.delete(session);

        if (wasConnecting && session.isCircuitProbe && reason !== 'error') {
            session.breaker.releaseProbe();
        }
        if (session.maxDurationTimer) {
            clearTimeout(session.maxDurationTimer);
            session.maxDurationTimer = null;
        }
        if (session.drainTimer) {
            clearTimeout(session.drainTimer);
            session.drainTimer = null;
        }
        session.connectAbort.abort();
        session.drainAbort.abort();

        try {
            session.stt?.cancel();
        } catch {
            // ignore provider teardown errors
        }
        session.stt = null;

        if (notifyClient) {
            sendJsonFrame(session.ws, {
                type: 'closed',
                sessionId: session.id,
                reason,
            });
            try {
                if (session.ws.readyState === WebSocket.OPEN) {
                    session.ws.close(1000, reason);
                }
            } catch {
                // ignore
            }
        }
    }
}
