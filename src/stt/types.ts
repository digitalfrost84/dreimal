/**
 * Canonical Speech-to-Text (STT) contracts for Dreimal dictation.
 *
 * Design invariant:
 *  - Browser <-> Dreimal always speaks ONE canonical wideband audio contract:
 *    16 kHz mono signed 16-bit little-endian PCM (`pcm_s16le`) over binary WS frames.
 *  - Every provider adapter hides its own wire protocol (streaming WS vs HTTP batch),
 *    authentication mechanism (API key vs OAuth), resampling/WAV framing, and VAD/drain details.
 *  - Secrets never leave the server process and never appear in status payloads or error strings.
 */

export const STT_AUDIO_CONTRACT = Object.freeze({
    encoding: 'pcm_s16le' as const,
    sampleRateHz: 16_000 as const,
    channels: 1 as const,
    bytesPerSample: 2 as const,
});

export type SttAudioContract = typeof STT_AUDIO_CONTRACT;

export type SttProviderMode = 'realtime' | 'batch';

export type CircuitBreakerState = 'closed' | 'open' | 'half_open';

export type TranscriptCleanupMode = 'clean' | 'verbatim';

export interface SttSessionCallbacks {
    /** Emitted once the upstream provider is ready to accept audio (or immediately for batch adapters). */
    readonly onReady: () => void;
    /** Emitted for live interim text (realtime providers only). */
    readonly onPartial: (text: string) => void;
    /** Emitted for each finalized/committed transcript segment. */
    readonly onTranscript: (text: string) => void;
    /** Emitted on terminal provider error; session will close immediately afterwards. */
    readonly onError: (error: Error) => void;
    /** Emitted once the provider has cleanly finished draining or closed. */
    readonly onClose: () => void;
}

export interface SttSessionRequest {
    /** Optional BCP-47 / ISO-639-1 language code (e.g. 'de', 'en'); omit or 'auto' for auto-detection. */
    readonly language?: string;
    /** Provider-agnostic disfluency cleanup mode ('clean' default vs 'verbatim'). */
    readonly cleanup?: TranscriptCleanupMode;
    readonly callbacks: SttSessionCallbacks;
}

/**
 * Active transcription session owned by a single relay connection.
 * Implementations must guarantee that after `cancel()` returns, no further callbacks fire.
 */
export interface SttSession {
    connect(signal: AbortSignal): Promise<void>;
    pushPcm16(frame: Buffer): void;
    /**
     * Requests graceful finalization (e.g. sending a final commit frame on streaming WS
     * or uploading buffered WAV audio on batch HTTP providers). Resolves once drained.
     */
    finish(signal: AbortSignal): Promise<void>;
    /** Immediate, idempotent teardown discarding any pending audio or late provider frames. */
    cancel(): void;
}

export interface SttProvider {
    readonly id: string;
    readonly label: string;
    readonly mode: SttProviderMode;
    readonly defaultModel: string;
    isConfigured(): boolean;
    createSession(request: SttSessionRequest): SttSession;
}

/** Public, secret-free provider status exposed via GET /v1/dictation/status (webgui-only). */
export interface SttProviderSummary {
    readonly id: string;
    readonly label: string;
    readonly mode: SttProviderMode;
    readonly model: string;
    readonly available: boolean;
    readonly circuitState: CircuitBreakerState;
}

/** Public, secret-free provider catalog entry for in-app STT setup UI. */
export interface SttCatalogEntry {
    readonly id: string;
    readonly label: string;
    readonly mode: SttProviderMode;
    readonly preset?: OpenAiCompatiblePreset;
    readonly defaultBaseUrl: string;
    readonly defaultModel: string;
    readonly baseUrl: string;
    readonly model: string;
    readonly requiresApiKey: boolean;
    readonly configured: boolean;
    readonly hasApiKey: boolean;
    readonly editableEndpoint: boolean;
}

export interface ElevenLabsProviderConfig {
    readonly enabled?: boolean;
    readonly apiKeyFile?: string;
    readonly apiKeyEnv?: string;
    readonly baseUrl?: string;
    readonly modelId?: string;
    readonly language?: string;
    readonly noVerbatim?: boolean;
    /** ElevenLabs background audio / noise / click filtering (default: true). */
    readonly filterBackgroundAudio?: boolean;
    readonly keyterms?: readonly string[];
    /** Scribe v3 Live (`scribe_v3_live`): track mid-session language switches (default: true when language is auto). */
    readonly multilangMode?: boolean;
    /** Scribe v3 Live (`scribe_v3_live`): optional ISO-639 language hints for multilingual detection. */
    readonly secondaryLanguages?: readonly string[];
    /** Scribe v3 Live (`scribe_v3_live`): optional natural-language post-edit instruction (<= 2000 chars). */
    readonly transcriptEdit?: string;
    readonly vadSilenceThresholdSecs?: number;
    readonly vadThreshold?: number;
    readonly minSpeechDurationMs?: number;
    readonly minSilenceDurationMs?: number;
}

export type OpenAiCompatiblePreset = 'groq' | 'deepinfra' | 'openai' | 'fireworks' | 'mistral';

export interface OpenAiCompatibleProviderConfig {
    readonly id: string;
    readonly enabled?: boolean;
    readonly label?: string;
    /** Optional built-in preset supplying default baseUrl, model, and label. */
    readonly preset?: OpenAiCompatiblePreset;
    /** Custom base URL (e.g. https://api.groq.com/openai/v1 or http://127.0.0.1:8000/v1). */
    readonly baseUrl?: string;
    readonly model?: string;
    readonly apiKeyFile?: string;
    readonly apiKeyEnv?: string;
    readonly language?: string;
    readonly keyterms?: readonly string[];
    readonly maxAudioBytes?: number;
    readonly timeoutMs?: number;
}

export interface DictationConfig {
    readonly enabled?: boolean;
    readonly defaultProvider?: string;
    readonly defaultLanguage?: string;
    readonly defaultCleanup?: TranscriptCleanupMode;
    readonly keyterms?: readonly string[];
    readonly maxConcurrentSessions?: number;
    readonly maxSessionDurationMs?: number;
    readonly connectTimeoutMs?: number;
    readonly drainTimeoutMs?: number;
    readonly providers?: {
        readonly elevenlabs?: ElevenLabsProviderConfig;
        readonly elevenlabsV3?: ElevenLabsProviderConfig;
        readonly openaiCompatible?: readonly OpenAiCompatibleProviderConfig[];
    };
}
