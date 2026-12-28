import { WebSocket } from 'ws';

import {
    STT_AUDIO_CONTRACT,
    type SttProvider,
    type SttSession,
    type SttSessionRequest,
} from '../types.ts';

export const ELEVENLABS_DEFAULT_BASE_URL = 'wss://api.elevenlabs.io';
export const ELEVENLABS_DEFAULT_MODEL = 'scribe_v2_realtime';
export const ELEVENLABS_SCRIBE_V3_MODEL = 'scribe_v3_live';
// Minimum normalized PCM16 RMS (~ -42 dBFS) to treat a trailing chunk as speech worth committing on stop.
const TRAILING_SPEECH_RMS_THRESHOLD = 0.008;

function computePcm16Rms(frame: Buffer): number {
    const samples = frame.length >> 1;
    if (samples === 0) return 0;
    let sumSq = 0;
    for (let i = 0; i < samples; i++) {
        const norm = frame.readInt16LE(i * 2) / 32768;
        sumSq += norm * norm;
    }
    return Math.sqrt(sumSq / samples);
}

interface ElevenLabsEvent {
    readonly message_type?: string;
    readonly text?: string;
    readonly error?: string;
    readonly message?: string;
    readonly code?: string;
}

export interface ElevenLabsSttOptions {
    /** Optional provider ID override (defaults to 'elevenlabs', or 'elevenlabs-v3' for Scribe v3 Live). */
    readonly id?: string;
    /** Optional UI label override. */
    readonly label?: string;
    /** Lazy secret resolver so rotated 0600 key files take effect on the next session without restart. */
    readonly resolveApiKey: () => string | null;
    readonly baseUrl?: string;
    readonly modelId?: string;
    readonly defaultLanguage?: string;
    /** Default native ElevenLabs `no_verbatim` setting when session cleanup mode is 'clean' (default: true). */
    readonly defaultNoVerbatim?: boolean;
    /** ElevenLabs background audio / noise / click filtering (default: true). */
    readonly filterBackgroundAudio?: boolean;
    /** Optional domain keyterms (max 100 on v2, max 1000 on scribe_v3_live) passed to ElevenLabs `keyterms` query params. */
    readonly keyterms?: readonly string[];
    /** Scribe v3 Live: enable mid-session multilingual tracking (default: true when language is auto). */
    readonly multilangMode?: boolean;
    /** Scribe v3 Live: optional ISO-639 secondary language hints. */
    readonly secondaryLanguages?: readonly string[];
    /** Scribe v3 Live: optional natural-language post-edit instruction (<= 2000 chars). */
    readonly transcriptEdit?: string;
    readonly vadSilenceThresholdSecs?: number;
    readonly vadThreshold?: number;
    readonly minSpeechDurationMs?: number;
    readonly minSilenceDurationMs?: number;
    readonly connectTimeoutMs?: number;
    /** Optional TLS CA override strictly for localhost hostile tests; rejectUnauthorized stays true. */
    readonly tlsCa?: string | Buffer;
}

function normalizeWsBaseUrl(raw?: string): string {
    const trimmed = (raw ?? ELEVENLABS_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    if (trimmed.startsWith('https://')) {
        return `wss://${trimmed.slice('https://'.length)}`;
    }
    if (trimmed.startsWith('http://')) {
        return `ws://${trimmed.slice('http://'.length)}`;
    }
    return trimmed;
}

function sanitizeLanguageCode(raw?: string): string | undefined {
    if (!raw) return undefined;
    const norm = raw.trim().toLowerCase();
    if (!norm || norm === 'auto') return undefined;
    if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i.test(norm)) {
        return undefined;
    }
    return norm;
}

function formatElevenLabsError(ev: ElevenLabsEvent): string {
    const detail =
        (typeof ev.error === 'string' && ev.error.trim()) ||
        (typeof ev.message === 'string' && ev.message.trim()) ||
        (typeof ev.code === 'string' && ev.code.trim()) ||
        'ElevenLabs realtime transcription error';
    return detail.slice(0, 300);
}

function normalizeKeyterms(raw: readonly string[] | undefined, maxCount: number): readonly string[] {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of raw) {
        if (typeof entry !== 'string') continue;
        const term = entry.trim();
        if (!term || term.length > 50) continue;
        const key = term.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(term);
        if (out.length >= maxCount) break;
    }
    return out;
}

function isScribeV3Model(modelId: string): boolean {
    return modelId.toLowerCase().startsWith('scribe_v3');
}

/**
 * ElevenLabs Scribe Realtime STT adapter (supports both `scribe_v2_realtime` and `scribe_v3_live`).
 *
 * Uses native `pcm_16000` (zero transcoding against Dreimal's canonical 16 kHz PCM16 contract),
 * dedicated `ws` TLS transport (isolated from Threema's global undici SPKI pinning pool),
 * optional native `no_verbatim` disfluency filtering + domain `keyterms`, Scribe v3 `multilang_mode`,
 * timestamp-companion echo deduplication, and lossless early close after final manual commit.
 */
export function createElevenLabsSttProvider(options: ElevenLabsSttOptions): SttProvider {
    const baseUrl = normalizeWsBaseUrl(options.baseUrl);
    const modelId = options.modelId?.trim() || ELEVENLABS_DEFAULT_MODEL;
    const isV3 = isScribeV3Model(modelId);
    const providerId = options.id?.trim() || (isV3 ? 'elevenlabs-v3' : 'elevenlabs');
    const providerLabel =
        options.label?.trim() || (isV3 ? 'ElevenLabs Scribe v3' : 'ElevenLabs Scribe v2');
    const defaultLang = sanitizeLanguageCode(options.defaultLanguage);
    const defaultNoVerbatim = options.defaultNoVerbatim !== false;
    const filterBackgroundAudio = options.filterBackgroundAudio !== false;
    const keyterms = normalizeKeyterms(options.keyterms, isV3 ? 1000 : 100);
    const secondaryLanguages = isV3
        ? (options.secondaryLanguages ?? [])
              .map((l) => sanitizeLanguageCode(l))
              .filter((l): l is string => typeof l === 'string')
        : [];
    const transcriptEdit =
        isV3 && typeof options.transcriptEdit === 'string' && options.transcriptEdit.trim().length > 0
            ? options.transcriptEdit.trim().slice(0, 2000)
            : undefined;
    const vadSilenceSecs = options.vadSilenceThresholdSecs;
    const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;

    return {
        id: providerId,
        label: providerLabel,
        mode: 'realtime',
        defaultModel: modelId,
        isConfigured(): boolean {
            const key = options.resolveApiKey();
            return typeof key === 'string' && key.length > 0;
        },
        createSession(req: SttSessionRequest): SttSession {
            const language = sanitizeLanguageCode(req.language) ?? defaultLang;
            // Translate provider-agnostic cleanup mode downward into ElevenLabs' native `no_verbatim`.
            const useNoVerbatim = req.cleanup === 'verbatim' ? false : defaultNoVerbatim;
            let ws: WebSocket | null = null;
            let ready = false;
            let cancelled = false;
            let closed = false;
            let draining = false;
            let hasSpeechSinceLastCommit = false;
            let hasPendingPartial = false;
            let pendingTimestampEcho: string | undefined;
            let drainResolve: (() => void) | null = null;

            const buildUrl = (): string => {
                const url = new URL(`${baseUrl}/v1/speech-to-text/realtime`);
                url.searchParams.set('model_id', modelId);
                url.searchParams.set('audio_format', 'pcm_16000');
                url.searchParams.set('commit_strategy', 'vad');
                url.searchParams.set('include_timestamps', 'false');
                url.searchParams.set('include_language_detection', 'false');
                if (useNoVerbatim) {
                    url.searchParams.set('no_verbatim', 'true');
                }
                url.searchParams.set('filter_background_audio', String(filterBackgroundAudio));
                for (const term of keyterms) {
                    url.searchParams.append('keyterms', term);
                }
                if (language) {
                    url.searchParams.set('language_code', language);
                }
                if (isV3) {
                    const useMultilang = options.multilangMode ?? !language;
                    if (useMultilang) {
                        url.searchParams.set('multilang_mode', 'true');
                    }
                    for (const secLang of secondaryLanguages) {
                        url.searchParams.append('secondary_languages', secLang);
                    }
                    if (transcriptEdit) {
                        url.searchParams.set('transcript_edit', transcriptEdit);
                    }
                }
                if (vadSilenceSecs !== undefined && vadSilenceSecs >= 0.3 && vadSilenceSecs <= 3.0) {
                    url.searchParams.set('vad_silence_threshold_secs', String(vadSilenceSecs));
                }
                if (options.vadThreshold !== undefined && options.vadThreshold >= 0.1 && options.vadThreshold <= 0.9) {
                    url.searchParams.set('vad_threshold', String(options.vadThreshold));
                }
                if (options.minSpeechDurationMs !== undefined) {
                    url.searchParams.set('min_speech_duration_ms', String(options.minSpeechDurationMs));
                }
                if (options.minSilenceDurationMs !== undefined) {
                    url.searchParams.set('min_silence_duration_ms', String(options.minSilenceDurationMs));
                }
                return url.toString();
            };

            const resolveDrain = () => {
                if (drainResolve) {
                    const fn = drainResolve;
                    drainResolve = null;
                    fn();
                }
            };

            const teardownSocket = (hard: boolean) => {
                const sock = ws;
                ws = null;
                if (!sock) return;
                sock.removeAllListeners();
                sock.on('error', () => undefined);
                try {
                    if (hard || sock.readyState === WebSocket.CONNECTING) {
                        sock.terminate();
                    } else if (sock.readyState === WebSocket.OPEN) {
                        sock.close(1000, 'done');
                    }
                } catch {
                    // ignore close errors during teardown
                }
            };

            const emitCloseOnce = () => {
                if (closed) return;
                closed = true;
                resolveDrain();
                if (!cancelled) {
                    req.callbacks.onClose();
                }
            };

            const emitErrorAndClose = (err: Error) => {
                teardownSocket(true);
                if (closed) return;
                closed = true;
                resolveDrain();
                if (!cancelled) {
                    req.callbacks.onError(err);
                }
            };

            return {
                connect(signal: AbortSignal): Promise<void> {
                    if (cancelled || signal.aborted) {
                        return Promise.reject(new Error('Dictation session cancelled before connect'));
                    }
                    const apiKey = options.resolveApiKey();
                    if (!apiKey) {
                        return Promise.reject(new Error('ElevenLabs API key is not configured'));
                    }

                    return new Promise<void>((resolve, reject) => {
                        let settled = false;
                        const settleOk = () => {
                            if (settled) return;
                            settled = true;
                            cleanupHandshakeListeners();
                            resolve();
                        };
                        const settleErr = (err: Error) => {
                            if (settled) return;
                            settled = true;
                            cleanupHandshakeListeners();
                            teardownSocket(true);
                            reject(err);
                        };

                        const onAbort = () => {
                            cancelled = true;
                            settleErr(new Error('ElevenLabs connect aborted'));
                        };
                        signal.addEventListener('abort', onAbort, { once: true });

                        const timer = setTimeout(() => {
                            settleErr(new Error(`ElevenLabs realtime connection timed out after ${connectTimeoutMs}ms`));
                        }, connectTimeoutMs);
                        timer.unref?.();

                        const cleanupHandshakeListeners = () => {
                            clearTimeout(timer);
                            signal.removeEventListener('abort', onAbort);
                        };

                        const sock = new WebSocket(buildUrl(), {
                            headers: { 'xi-api-key': apiKey },
                            handshakeTimeout: connectTimeoutMs,
                            rejectUnauthorized: true,
                            ...(options.tlsCa !== undefined ? { ca: options.tlsCa } : {}),
                        });
                        ws = sock;

                        sock.on('unexpected-response', (_req, res) => {
                            const status = res.statusCode ?? 0;
                            const chunks: Buffer[] = [];
                            let total = 0;
                            res.on('data', (c: Buffer) => {
                                if (total < 1024) {
                                    chunks.push(c);
                                    total += c.length;
                                }
                            });
                            res.on('end', () => {
                                const msg =
                                    status === 401 || status === 403
                                        ? `ElevenLabs rejected credentials (HTTP ${status})`
                                        : status === 429
                                          ? 'ElevenLabs rate limit or quota exceeded (HTTP 429)'
                                          : `ElevenLabs handshake failed (HTTP ${status})`;
                                settleErr(new Error(msg));
                            });
                        });

                        sock.on('message', (rawData) => {
                            if (cancelled) return;
                            let ev: ElevenLabsEvent;
                            try {
                                const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
                                ev = JSON.parse(text) as ElevenLabsEvent;
                            } catch {
                                return;
                            }

                            if (ev.message_type === 'session_started') {
                                ready = true;
                                pendingTimestampEcho = undefined;
                                settleOk();
                                if (!cancelled) {
                                    req.callbacks.onReady();
                                }
                                return;
                            }

                            const isError =
                                typeof ev.error === 'string' ||
                                ev.message_type === 'rate_limited' ||
                                (typeof ev.message_type === 'string' && ev.message_type.includes('error'));
                            if (isError) {
                                const err = new Error(formatElevenLabsError(ev));
                                if (!ready) {
                                    settleErr(err);
                                } else {
                                    emitErrorAndClose(err);
                                }
                                return;
                            }

                            switch (ev.message_type) {
                                case 'partial_transcript':
                                    if (typeof ev.text === 'string') {
                                        hasPendingPartial = ev.text.trim().length > 0;
                                        req.callbacks.onPartial(ev.text);
                                    }
                                    return;

                                case 'committed_transcript':
                                case 'committed_transcript_with_timestamps': {
                                    const hasTimestamps = ev.message_type !== 'committed_transcript';
                                    const isEcho = hasTimestamps && pendingTimestampEcho === ev.text;
                                    pendingTimestampEcho = hasTimestamps ? undefined : ev.text;
                                    if (isEcho) {
                                        return;
                                    }
                                    hasSpeechSinceLastCommit = false;
                                    hasPendingPartial = false;
                                    if (typeof ev.text === 'string' && ev.text.trim().length > 0) {
                                        req.callbacks.onTranscript(ev.text);
                                    }
                                    // Lossless early close once final commit settled during drain.
                                    if (draining) {
                                        teardownSocket(false);
                                        emitCloseOnce();
                                    }
                                    return;
                                }

                                default:
                                    return;
                            }
                        });

                        sock.on('error', (err) => {
                            const wrapped = new Error(`ElevenLabs WebSocket error: ${err.message}`);
                            if (!ready) {
                                settleErr(wrapped);
                            } else {
                                emitErrorAndClose(wrapped);
                            }
                        });

                        sock.on('close', (code) => {
                            if (!ready) {
                                settleErr(
                                    new Error(`ElevenLabs connection closed before session_started (code ${code})`),
                                );
                                return;
                            }
                            if (draining || code === 1000) {
                                teardownSocket(false);
                                emitCloseOnce();
                            } else {
                                emitErrorAndClose(
                                    new Error(`ElevenLabs connection closed unexpectedly (code ${code})`),
                                );
                            }
                        });
                    });
                },

                pushPcm16(frame: Buffer): void {
                    if (cancelled || closed || !ready || draining || !ws || ws.readyState !== WebSocket.OPEN) {
                        return;
                    }
                    if (frame.length === 0) return;
                    if (computePcm16Rms(frame) >= TRAILING_SPEECH_RMS_THRESHOLD) {
                        hasSpeechSinceLastCommit = true;
                    }
                    ws.send(
                        JSON.stringify({
                            message_type: 'input_audio_chunk',
                            audio_base_64: frame.toString('base64'),
                            sample_rate: STT_AUDIO_CONTRACT.sampleRateHz,
                            commit: false,
                        }),
                    );
                },

                finish(signal: AbortSignal): Promise<void> {
                    if (cancelled || closed || !ws || ws.readyState !== WebSocket.OPEN) {
                        teardownSocket(false);
                        emitCloseOnce();
                        return Promise.resolve();
                    }

                    draining = true;

                    // If VAD already committed all speech and no speech or pending partial arrived since,
                    // close cleanly without forcing a manual commit on a silent/noise tail.
                    if (!hasSpeechSinceLastCommit && !hasPendingPartial) {
                        teardownSocket(false);
                        emitCloseOnce();
                        return Promise.resolve();
                    }

                    return new Promise<void>((resolve) => {
                        const onAbort = () => {
                            teardownSocket(false);
                            emitCloseOnce();
                            resolve();
                        };
                        if (signal.aborted) {
                            onAbort();
                            return;
                        }
                        signal.addEventListener('abort', onAbort, { once: true });
                        drainResolve = () => {
                            signal.removeEventListener('abort', onAbort);
                            resolve();
                        };

                        try {
                            ws!.send(
                                JSON.stringify({
                                    message_type: 'input_audio_chunk',
                                    audio_base_64: '',
                                    sample_rate: STT_AUDIO_CONTRACT.sampleRateHz,
                                    commit: true,
                                }),
                            );
                        } catch {
                            onAbort();
                        }
                    });
                },

                cancel(): void {
                    cancelled = true;
                    teardownSocket(true);
                    closed = true;
                    resolveDrain();
                },
            };
        },
    };
}
