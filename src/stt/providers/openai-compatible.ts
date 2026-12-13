import { Agent, fetch as undiciFetch, FormData as UndiciFormData } from 'undici';

import {
    STT_AUDIO_CONTRACT,
    type OpenAiCompatiblePreset,
    type SttProvider,
    type SttSession,
    type SttSessionRequest,
} from '../types.ts';

export interface OpenAiCompatiblePresetSpec {
    readonly label: string;
    readonly baseUrl: string;
    readonly model: string;
}

export const OPENAI_COMPAT_STT_PRESETS: Readonly<Record<OpenAiCompatiblePreset, OpenAiCompatiblePresetSpec>> =
    Object.freeze({
        groq: {
            label: 'Groq Whisper',
            baseUrl: 'https://api.groq.com/openai/v1',
            model: 'whisper-large-v3-turbo',
        },
        deepinfra: {
            label: 'DeepInfra Whisper',
            baseUrl: 'https://api.deepinfra.com/v1/openai',
            model: 'openai/whisper-large-v3-turbo',
        },
        openai: {
            label: 'OpenAI Transcribe',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-4o-mini-transcribe',
        },
        fireworks: {
            label: 'Fireworks Whisper',
            baseUrl: 'https://audio-turbo.us-virginia-1.direct.fireworks.ai/v1',
            model: 'whisper-v3-turbo',
        },
        mistral: {
            label: 'Mistral Voxtral',
            baseUrl: 'https://api.mistral.ai/v1',
            model: 'voxtral-mini-latest',
        },
    });

const DEFAULT_MAX_AUDIO_BYTES = 24 * 1024 * 1024; // 24 MiB (~12.5 min @ 16 kHz mono PCM16, under 25 MiB API limits)
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const MIN_AUDIO_BYTES = 640; // ~20 ms of 16 kHz mono PCM16

export interface OpenAiCompatibleSttOptions {
    readonly id: string;
    readonly label?: string;
    readonly preset?: OpenAiCompatiblePreset;
    /** Base URL (e.g. https://api.groq.com/openai/v1 or http://127.0.0.1:8000/v1). */
    readonly baseUrl?: string;
    readonly model?: string;
    /** Optional lazy secret resolver; required for remote HTTPS endpoints, optional for loopback HTTP. */
    readonly resolveApiKey?: () => string | null;
    readonly defaultLanguage?: string;
    /** Optional domain keyterms joined into Whisper's `prompt` hint. */
    readonly keyterms?: readonly string[];
    readonly maxAudioBytes?: number;
    readonly timeoutMs?: number;
    /** Optional TLS CA override strictly for localhost tests; rejectUnauthorized stays true. */
    readonly tlsCa?: string | Buffer;
}

function isLoopbackHost(hostname: string): boolean {
    const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return h === '127.0.0.1' || h === '::1' || h === 'localhost';
}

function normalizeEndpoint(rawBaseUrl: string): { readonly url: string; readonly isLoopback: boolean } {
    const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
    const parsed = new URL(trimmed);
    const loopback = isLoopbackHost(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
        throw new Error(
            `OpenAI-compatible STT baseUrl must use https:// (or http:// on loopback), got: ${rawBaseUrl}`,
        );
    }
    const url = parsed.pathname.endsWith('/audio/transcriptions')
        ? parsed.toString()
        : `${trimmed}/audio/transcriptions`;
    return { url, isLoopback: loopback };
}

function sanitizeLanguageCode(raw?: string): string | undefined {
    if (!raw) return undefined;
    const norm = raw.trim().toLowerCase();
    if (!norm || norm === 'auto') return undefined;
    // OpenAI / Whisper expects ISO-639-1 (e.g. 'de', 'en')
    const primary = norm.split('-')[0] ?? '';
    if (!/^[a-z]{2,3}$/.test(primary)) {
        return undefined;
    }
    return primary;
}

function buildKeytermPrompt(raw?: readonly string[]): string | undefined {
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    const seen = new Set<string>();
    const terms: string[] = [];
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        const term = item.trim();
        if (!term || term.length > 50) continue;
        const key = term.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        terms.push(term);
        if (terms.length >= 60) break;
    }
    return terms.length > 0 ? terms.join(', ').slice(0, 600) : undefined;
}

/**
 * Wraps raw signed 16-bit little-endian PCM bytes in a standard 44-byte RIFF/WAVE header.
 */
export function encodePcm16Wav(
    pcmBytes: Uint8Array,
    sampleRateHz: number = STT_AUDIO_CONTRACT.sampleRateHz,
    channels: number = STT_AUDIO_CONTRACT.channels,
): Buffer {
    const bitsPerSample = STT_AUDIO_CONTRACT.bytesPerSample * 8;
    const byteRate = sampleRateHz * channels * STT_AUDIO_CONTRACT.bytesPerSample;
    const blockAlign = channels * STT_AUDIO_CONTRACT.bytesPerSample;
    const dataSize = pcmBytes.byteLength;
    const buf = Buffer.allocUnsafe(44 + dataSize);

    buf.write('RIFF', 0, 'ascii');
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write('WAVE', 8, 'ascii');
    buf.write('fmt ', 12, 'ascii');
    buf.writeUInt32LE(16, 16); // PCM fmt chunk size
    buf.writeUInt16LE(1, 20); // PCM format = 1
    buf.writeUInt16LE(channels, 22);
    buf.writeUInt32LE(sampleRateHz, 24);
    buf.writeUInt32LE(byteRate, 28);
    buf.writeUInt16LE(blockAlign, 32);
    buf.writeUInt16LE(bitsPerSample, 34);
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(dataSize, 40);
    buf.set(pcmBytes, 44);
    return buf;
}

/**
 * Generic OpenAI-compatible batch STT adapter (`POST <baseUrl>/audio/transcriptions`).
 *
 * Works with Groq, DeepInfra, OpenAI, Fireworks, Mistral, and local servers
 * (whisper.cpp, faster-whisper-server, speaches, vLLM) via one isolated TLS client.
 */
export function createOpenAiCompatibleSttProvider(options: OpenAiCompatibleSttOptions): SttProvider {
    const presetSpec = options.preset ? OPENAI_COMPAT_STT_PRESETS[options.preset] : undefined;
    const rawBaseUrl = options.baseUrl?.trim() || presetSpec?.baseUrl;
    const model = options.model?.trim() || presetSpec?.model;
    if (!rawBaseUrl || !model) {
        throw new Error(
            `OpenAI-compatible STT provider "${options.id}" requires baseUrl and model (or a valid preset)`,
        );
    }

    const endpoint = normalizeEndpoint(rawBaseUrl);
    const label = options.label?.trim() || presetSpec?.label || options.id;
    const defaultLang = sanitizeLanguageCode(options.defaultLanguage);
    const keytermPrompt = buildKeytermPrompt(options.keyterms);
    const maxAudioBytes = Math.max(64 * 1024, options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES);
    const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);

    // Dedicated undici Agent so STT uploads use standard CA verification isolated from Threema SPKI pinning.
    const dispatcher = new Agent({
        connect: {
            rejectUnauthorized: true,
            ...(options.tlsCa !== undefined ? { ca: options.tlsCa } : {}),
        },
    });

    return {
        id: options.id,
        label,
        mode: 'batch',
        defaultModel: model,
        isConfigured(): boolean {
            const key = options.resolveApiKey?.() ?? null;
            if (typeof key === 'string' && key.length > 0) {
                return true;
            }
            return endpoint.isLoopback;
        },
        createSession(req: SttSessionRequest): SttSession {
            const language = sanitizeLanguageCode(req.language) ?? defaultLang;
            const chunks: Buffer[] = [];
            let bufferedBytes = 0;
            let cancelled = false;
            let closed = false;
            let uploadAbort: AbortController | null = null;

            const emitCloseOnce = () => {
                if (closed) return;
                closed = true;
                if (!cancelled) {
                    req.callbacks.onClose();
                }
            };

            const emitErrorAndClose = (err: Error) => {
                if (closed) return;
                closed = true;
                if (!cancelled) {
                    req.callbacks.onError(err);
                }
            };

            return {
                connect(signal: AbortSignal): Promise<void> {
                    if (cancelled || signal.aborted) {
                        return Promise.reject(new Error('Dictation session cancelled before connect'));
                    }
                    const key = options.resolveApiKey?.() ?? null;
                    if (!key && !endpoint.isLoopback) {
                        return Promise.reject(new Error(`STT provider "${options.id}" API key is not configured`));
                    }
                    req.callbacks.onReady();
                    return Promise.resolve();
                },

                pushPcm16(frame: Buffer): void {
                    if (cancelled || closed || frame.length === 0) return;
                    if (bufferedBytes + frame.length > maxAudioBytes) {
                        return;
                    }
                    chunks.push(Buffer.from(frame));
                    bufferedBytes += frame.length;
                },

                async finish(signal: AbortSignal): Promise<void> {
                    if (cancelled || closed) {
                        emitCloseOnce();
                        return;
                    }
                    if (bufferedBytes < MIN_AUDIO_BYTES) {
                        emitCloseOnce();
                        return;
                    }

                    const apiKey = options.resolveApiKey?.() ?? null;
                    if (!apiKey && !endpoint.isLoopback) {
                        emitErrorAndClose(new Error(`STT provider "${options.id}" API key is not configured`));
                        return;
                    }

                    const pcm = Buffer.concat(chunks, bufferedBytes);
                    chunks.length = 0;
                    const wav = encodePcm16Wav(pcm);

                    const form = new UndiciFormData();
                    form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'dictation.wav');
                    form.append('model', model);
                    form.append('response_format', 'json');
                    if (language) {
                        form.append('language', language);
                    }
                    if (keytermPrompt) {
                        form.append('prompt', keytermPrompt);
                    }

                    const headers: Record<string, string> = {};
                    if (apiKey) {
                        headers.authorization = `Bearer ${apiKey}`;
                    }

                    uploadAbort = new AbortController();
                    const onOuterAbort = () => uploadAbort?.abort();
                    signal.addEventListener('abort', onOuterAbort, { once: true });
                    const timer = setTimeout(() => uploadAbort?.abort(), timeoutMs);
                    timer.unref?.();

                    try {
                        const res = await undiciFetch(endpoint.url, {
                            method: 'POST',
                            headers,
                            body: form,
                            dispatcher,
                            signal: uploadAbort.signal,
                        });

                        if (cancelled) return;

                        if (!res.ok) {
                            const status = res.status;
                            // Consume body boundedly without exposing secrets
                            await res.text().catch(() => '');
                            const msg =
                                status === 401 || status === 403
                                    ? `${label} rejected credentials (HTTP ${status})`
                                    : status === 429
                                      ? `${label} rate limit or quota exceeded (HTTP 429)`
                                      : `${label} transcription failed (HTTP ${status})`;
                            emitErrorAndClose(new Error(msg));
                            return;
                        }

                        const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
                        const rawBody = await res.text();
                        if (cancelled) return;

                        let text = '';
                        if (contentType.includes('application/json')) {
                            const parsed = JSON.parse(rawBody) as { text?: unknown };
                            text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
                        } else {
                            text = rawBody.trim();
                        }

                        if (text.length > 0) {
                            req.callbacks.onTranscript(text);
                        }
                        emitCloseOnce();
                    } catch (err) {
                        if (cancelled) return;
                        const isAbort = err instanceof Error && err.name === 'AbortError';
                        const msg = isAbort
                            ? `${label} transcription timed out`
                            : `${label} transcription request failed`;
                        emitErrorAndClose(new Error(msg));
                    } finally {
                        clearTimeout(timer);
                        signal.removeEventListener('abort', onOuterAbort);
                        uploadAbort = null;
                    }
                },

                cancel(): void {
                    cancelled = true;
                    closed = true;
                    chunks.length = 0;
                    uploadAbort?.abort();
                    uploadAbort = null;
                },
            };
        },
    };
}
