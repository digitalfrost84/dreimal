import * as fs from 'node:fs';
import * as path from 'node:path';

import { ProviderCircuitBreaker } from './circuit-breaker.ts';
import { createElevenLabsSttProvider, ELEVENLABS_SCRIBE_V3_MODEL } from './providers/elevenlabs.ts';
import { createOpenAiCompatibleSttProvider, OPENAI_COMPAT_STT_PRESETS } from './providers/openai-compatible.ts';
import type {
    DictationConfig,
    OpenAiCompatiblePreset,
    SttCatalogEntry,
    SttProvider,
    SttProviderMode,
    SttProviderSummary,
    TranscriptCleanupMode,
} from './types.ts';

export interface SttCatalogSpec {
    readonly id: string;
    readonly label: string;
    readonly mode: SttProviderMode;
    readonly preset?: OpenAiCompatiblePreset;
    readonly defaultBaseUrl: string;
    readonly defaultModel: string;
    readonly requiresApiKey: boolean;
    readonly editableEndpoint: boolean;
}

export const STT_PROVIDER_CATALOG: readonly SttCatalogSpec[] = Object.freeze([
    {
        id: 'elevenlabs',
        label: 'ElevenLabs Scribe (v2 & v3)',
        mode: 'realtime',
        defaultBaseUrl: 'https://api.elevenlabs.io',
        defaultModel: 'scribe_v2_realtime',
        requiresApiKey: true,
        editableEndpoint: false,
    },
    {
        id: 'groq',
        label: OPENAI_COMPAT_STT_PRESETS.groq.label,
        mode: 'batch',
        preset: 'groq',
        defaultBaseUrl: OPENAI_COMPAT_STT_PRESETS.groq.baseUrl,
        defaultModel: OPENAI_COMPAT_STT_PRESETS.groq.model,
        requiresApiKey: true,
        editableEndpoint: false,
    },
    {
        id: 'openai',
        label: OPENAI_COMPAT_STT_PRESETS.openai.label,
        mode: 'batch',
        preset: 'openai',
        defaultBaseUrl: OPENAI_COMPAT_STT_PRESETS.openai.baseUrl,
        defaultModel: OPENAI_COMPAT_STT_PRESETS.openai.model,
        requiresApiKey: true,
        editableEndpoint: false,
    },
    {
        id: 'deepinfra',
        label: OPENAI_COMPAT_STT_PRESETS.deepinfra.label,
        mode: 'batch',
        preset: 'deepinfra',
        defaultBaseUrl: OPENAI_COMPAT_STT_PRESETS.deepinfra.baseUrl,
        defaultModel: OPENAI_COMPAT_STT_PRESETS.deepinfra.model,
        requiresApiKey: true,
        editableEndpoint: false,
    },
    {
        id: 'fireworks',
        label: OPENAI_COMPAT_STT_PRESETS.fireworks.label,
        mode: 'batch',
        preset: 'fireworks',
        defaultBaseUrl: OPENAI_COMPAT_STT_PRESETS.fireworks.baseUrl,
        defaultModel: OPENAI_COMPAT_STT_PRESETS.fireworks.model,
        requiresApiKey: true,
        editableEndpoint: false,
    },
    {
        id: 'mistral',
        label: OPENAI_COMPAT_STT_PRESETS.mistral.label,
        mode: 'batch',
        preset: 'mistral',
        defaultBaseUrl: OPENAI_COMPAT_STT_PRESETS.mistral.baseUrl,
        defaultModel: OPENAI_COMPAT_STT_PRESETS.mistral.model,
        requiresApiKey: true,
        editableEndpoint: false,
    },
    {
        id: 'local-whisper',
        label: 'Lokal / Custom (OpenAI-kompatibel)',
        mode: 'batch',
        defaultBaseUrl: 'http://127.0.0.1:8000/v1',
        defaultModel: 'whisper-1',
        requiresApiKey: false,
        editableEndpoint: true,
    },
]);

function readPrivateKeyFile(filePath: string): string | null {
    const resolved = path.resolve(filePath);
    let st: fs.Stats;
    try {
        st = fs.statSync(resolved);
    } catch {
        return null;
    }
    if (!st.isFile()) {
        throw new Error(`STT key file is not a regular file: ${resolved}`);
    }
    if (process.platform !== 'win32') {
        const mode = st.mode & 0o777;
        if ((mode & 0o077) !== 0) {
            throw new Error(
                `STT key file has unsafe permissions 0${mode.toString(8)} (${resolved}); must be 0600 or stricter`,
            );
        }
    }
    const val = fs.readFileSync(resolved, 'utf8').trim();
    return val.length > 0 ? val : null;
}

function makeSecretResolver(opts: {
    readonly apiKeyFile?: string;
    readonly apiKeyEnv?: string;
}): () => string | null {
    return () => {
        if (opts.apiKeyFile) {
            const fromFile = readPrivateKeyFile(opts.apiKeyFile);
            if (fromFile) return fromFile;
        }
        if (opts.apiKeyEnv) {
            const fromEnv = process.env[opts.apiKeyEnv]?.trim();
            if (fromEnv) return fromEnv;
        }
        return null;
    };
}

export interface SttRegistryOptions {
    readonly config?: DictationConfig;
    /** Optional directly injected providers (for tests or future extensions). */
    readonly providers?: readonly SttProvider[];
    readonly failureThreshold?: number;
    readonly cooldownMs?: number;
    readonly nowMs?: () => number;
}

/**
 * Owns configured STT providers and their per-provider Circuit Breakers.
 * New providers (OpenAI Realtime, DeepInfra Whisper, local Whisper) plug in here
 * without changing the relay, HTTP API, or browser audio contract.
 */
export class SttRegistry {
    public enabled: boolean = false;
    public defaultProviderId: string | undefined;
    public defaultLanguage: string = 'auto';
    public defaultCleanup: TranscriptCleanupMode = 'clean';
    private readonly _providers = new Map<string, SttProvider>();
    private readonly _breakers = new Map<string, ProviderCircuitBreaker>();
    private readonly _injectedProviders: readonly SttProvider[];
    private readonly _breakerOpts: {
        readonly failureThreshold?: number;
        readonly cooldownMs?: number;
        readonly nowMs?: () => number;
    };
    private _config: DictationConfig | undefined;

    public constructor(options: SttRegistryOptions = {}) {
        this._injectedProviders = options.providers ? [...options.providers] : [];
        this._breakerOpts = {
            failureThreshold: options.failureThreshold,
            cooldownMs: options.cooldownMs,
            nowMs: options.nowMs,
        };
        this.reload(options.config);
    }

    public getConfigSnapshot(): DictationConfig | undefined {
        return this._config;
    }

    public reload(cfg?: DictationConfig): void {
        this._config = cfg;
        this._providers.clear();
        this._breakers.clear();
        this.enabled = cfg?.enabled ?? this._injectedProviders.length > 0;
        this.defaultLanguage = cfg?.defaultLanguage?.trim() || 'auto';
        this.defaultCleanup = cfg?.defaultCleanup === 'verbatim' ? 'verbatim' : 'clean';

        const register = (provider: SttProvider) => {
            this._providers.set(provider.id, provider);
            this._breakers.set(provider.id, new ProviderCircuitBreaker(this._breakerOpts));
        };

        for (const p of this._injectedProviders) {
            register(p);
        }

        const elCfg = cfg?.providers?.elevenlabs;
        const elV3Cfg = cfg?.providers?.elevenlabsV3;

        if (elCfg && elCfg.enabled !== false && !this._providers.has('elevenlabs')) {
            const combinedKeyterms = [...(cfg?.keyterms ?? []), ...(elCfg.keyterms ?? [])];
            const elSecretResolver = makeSecretResolver({
                apiKeyFile: elCfg.apiKeyFile,
                apiKeyEnv: elCfg.apiKeyEnv,
            });
            register(
                createElevenLabsSttProvider({
                    id: 'elevenlabs',
                    resolveApiKey: elSecretResolver,
                    baseUrl: elCfg.baseUrl,
                    modelId: elCfg.modelId,
                    defaultLanguage: elCfg.language ?? this.defaultLanguage,
                    defaultNoVerbatim: elCfg.noVerbatim ?? this.defaultCleanup !== 'verbatim',
                    filterBackgroundAudio: elCfg.filterBackgroundAudio,
                    keyterms: combinedKeyterms,
                    multilangMode: elCfg.multilangMode,
                    secondaryLanguages: elCfg.secondaryLanguages,
                    transcriptEdit: elCfg.transcriptEdit,
                    vadSilenceThresholdSecs: elCfg.vadSilenceThresholdSecs,
                    vadThreshold: elCfg.vadThreshold,
                    minSpeechDurationMs: elCfg.minSpeechDurationMs,
                    minSilenceDurationMs: elCfg.minSilenceDurationMs,
                    connectTimeoutMs: cfg?.connectTimeoutMs,
                }),
            );

            // Auto-register ElevenLabs Scribe v3 Live alongside v2 using the same API key
            // unless explicitly disabled or already selected as the primary `elevenlabs` model.
            const primaryIsV3 = (elCfg.modelId ?? '').toLowerCase().startsWith('scribe_v3');
            if (!primaryIsV3 && elV3Cfg?.enabled !== false && !this._providers.has('elevenlabs-v3')) {
                const v3Keyterms = [...combinedKeyterms, ...(elV3Cfg?.keyterms ?? [])];
                const v3Resolver =
                    elV3Cfg?.apiKeyFile || elV3Cfg?.apiKeyEnv
                        ? makeSecretResolver({
                              apiKeyFile: elV3Cfg.apiKeyFile ?? elCfg.apiKeyFile,
                              apiKeyEnv: elV3Cfg.apiKeyEnv ?? elCfg.apiKeyEnv,
                          })
                        : elSecretResolver;
                register(
                    createElevenLabsSttProvider({
                        id: 'elevenlabs-v3',
                        label: 'ElevenLabs Scribe v3',
                        resolveApiKey: v3Resolver,
                        baseUrl: elV3Cfg?.baseUrl ?? elCfg.baseUrl,
                        modelId: elV3Cfg?.modelId ?? ELEVENLABS_SCRIBE_V3_MODEL,
                        defaultLanguage: elV3Cfg?.language ?? elCfg.language ?? this.defaultLanguage,
                        defaultNoVerbatim: elV3Cfg?.noVerbatim ?? elCfg.noVerbatim ?? this.defaultCleanup !== 'verbatim',
                        filterBackgroundAudio: elV3Cfg?.filterBackgroundAudio ?? elCfg.filterBackgroundAudio,
                        keyterms: v3Keyterms,
                        multilangMode: elV3Cfg?.multilangMode,
                        secondaryLanguages: elV3Cfg?.secondaryLanguages,
                        transcriptEdit: elV3Cfg?.transcriptEdit,
                        vadSilenceThresholdSecs: elV3Cfg?.vadSilenceThresholdSecs ?? elCfg.vadSilenceThresholdSecs,
                        vadThreshold: elV3Cfg?.vadThreshold ?? elCfg.vadThreshold,
                        minSpeechDurationMs: elV3Cfg?.minSpeechDurationMs ?? elCfg.minSpeechDurationMs,
                        minSilenceDurationMs: elV3Cfg?.minSilenceDurationMs ?? elCfg.minSilenceDurationMs,
                        connectTimeoutMs: cfg?.connectTimeoutMs,
                    }),
                );
            }
        } else if (elV3Cfg && elV3Cfg.enabled !== false && !this._providers.has('elevenlabs-v3')) {
            const v3Keyterms = [...(cfg?.keyterms ?? []), ...(elV3Cfg.keyterms ?? [])];
            register(
                createElevenLabsSttProvider({
                    id: 'elevenlabs-v3',
                    label: 'ElevenLabs Scribe v3',
                    resolveApiKey: makeSecretResolver({
                        apiKeyFile: elV3Cfg.apiKeyFile,
                        apiKeyEnv: elV3Cfg.apiKeyEnv,
                    }),
                    baseUrl: elV3Cfg.baseUrl,
                    modelId: elV3Cfg.modelId ?? ELEVENLABS_SCRIBE_V3_MODEL,
                    defaultLanguage: elV3Cfg.language ?? this.defaultLanguage,
                    defaultNoVerbatim: elV3Cfg.noVerbatim ?? this.defaultCleanup !== 'verbatim',
                    filterBackgroundAudio: elV3Cfg.filterBackgroundAudio,
                    keyterms: v3Keyterms,
                    multilangMode: elV3Cfg.multilangMode,
                    secondaryLanguages: elV3Cfg.secondaryLanguages,
                    transcriptEdit: elV3Cfg.transcriptEdit,
                    vadSilenceThresholdSecs: elV3Cfg.vadSilenceThresholdSecs,
                    vadThreshold: elV3Cfg.vadThreshold,
                    minSpeechDurationMs: elV3Cfg.minSpeechDurationMs,
                    minSilenceDurationMs: elV3Cfg.minSilenceDurationMs,
                    connectTimeoutMs: cfg?.connectTimeoutMs,
                }),
            );
        }

        const oaiEntries = cfg?.providers?.openaiCompatible;
        if (Array.isArray(oaiEntries)) {
            for (const entry of oaiEntries) {
                if (!entry || entry.enabled === false) continue;
                const id = typeof entry.id === 'string' ? entry.id.trim() : '';
                if (!id || this._providers.has(id)) continue;
                const combinedKeyterms = [...(cfg?.keyterms ?? []), ...(entry.keyterms ?? [])];
                register(
                    createOpenAiCompatibleSttProvider({
                        id,
                        label: entry.label,
                        preset: entry.preset,
                        baseUrl: entry.baseUrl,
                        model: entry.model,
                        resolveApiKey:
                            entry.apiKeyFile || entry.apiKeyEnv
                                ? makeSecretResolver({
                                      apiKeyFile: entry.apiKeyFile,
                                      apiKeyEnv: entry.apiKeyEnv,
                                  })
                                : undefined,
                        defaultLanguage: entry.language ?? this.defaultLanguage,
                        keyterms: combinedKeyterms,
                        maxAudioBytes: entry.maxAudioBytes,
                        timeoutMs: entry.timeoutMs,
                    }),
                );
            }
        }

        const requestedDefault = cfg?.defaultProvider?.trim();
        if (requestedDefault && this._providers.has(requestedDefault)) {
            this.defaultProviderId = requestedDefault;
        } else {
            this.defaultProviderId = this._providers.keys().next().value;
        }
    }

    public getCatalog(): readonly SttCatalogEntry[] {
        const cfg = this._config;
        const oaiEntries = Array.isArray(cfg?.providers?.openaiCompatible) ? cfg!.providers!.openaiCompatible! : [];
        return STT_PROVIDER_CATALOG.map((spec) => {
            if (spec.id === 'elevenlabs') {
                const elCfg = cfg?.providers?.elevenlabs;
                const prov = this._providers.get('elevenlabs') ?? this._providers.get('elevenlabs-v3');
                let hasKey = false;
                try {
                    hasKey = Boolean(prov?.isConfigured());
                } catch {
                    hasKey = false;
                }
                return {
                    ...spec,
                    baseUrl: elCfg?.baseUrl || spec.defaultBaseUrl,
                    model: elCfg?.modelId || spec.defaultModel,
                    configured: Boolean(prov) && hasKey,
                    hasApiKey: hasKey,
                };
            }
            const oai = oaiEntries.find((e) => e && e.id === spec.id && e.enabled !== false);
            const prov = this._providers.get(spec.id);
            let configured = false;
            let hasKey = false;
            if (prov) {
                try {
                    configured = prov.isConfigured();
                } catch {
                    configured = false;
                }
            }
            if (oai && (oai.apiKeyFile || oai.apiKeyEnv)) {
                try {
                    hasKey = Boolean(
                        makeSecretResolver({ apiKeyFile: oai.apiKeyFile, apiKeyEnv: oai.apiKeyEnv })(),
                    );
                } catch {
                    hasKey = false;
                }
            }
            return {
                ...spec,
                baseUrl: oai?.baseUrl || spec.defaultBaseUrl,
                model: oai?.model || spec.defaultModel,
                configured: Boolean(oai) && configured,
                hasApiKey: hasKey,
            };
        });
    }

    public getStatus(): {
        readonly enabled: boolean;
        readonly defaultProvider: string | null;
        readonly defaultLanguage: string;
        readonly defaultCleanup: TranscriptCleanupMode;
        readonly providers: readonly SttProviderSummary[];
        readonly catalog: readonly SttCatalogEntry[];
    } {
        const summaries: SttProviderSummary[] = [];
        for (const provider of this._providers.values()) {
            const breaker = this._breakers.get(provider.id)!;
            let configured = false;
            try {
                configured = provider.isConfigured();
            } catch {
                configured = false;
            }
            summaries.push({
                id: provider.id,
                label: provider.label,
                mode: provider.mode,
                model: provider.defaultModel,
                available: this.enabled && configured,
                circuitState: breaker.state,
            });
        }

        const anyAvailable = summaries.some((p) => p.available);
        return {
            enabled: this.enabled && anyAvailable,
            defaultProvider: this.defaultProviderId ?? null,
            defaultLanguage: this.defaultLanguage,
            defaultCleanup: this.defaultCleanup,
            providers: summaries,
            catalog: this.getCatalog(),
        };
    }

    public resolveProvider(requestedId?: string): {
        readonly provider: SttProvider;
        readonly breaker: ProviderCircuitBreaker;
    } | null {
        if (!this.enabled) return null;
        const normalized = requestedId?.trim();
        const candidateId = normalized && normalized !== 'auto' ? normalized : this.defaultProviderId;
        if (candidateId) {
            const provider = this._providers.get(candidateId);
            const breaker = this._breakers.get(candidateId);
            if (provider && breaker) {
                return { provider, breaker };
            }
        }
        // Non-dangling fallback:
        // if requested provider was removed, fall back deterministically to defaultProviderId or first registered provider.
        if (this.defaultProviderId && this.defaultProviderId !== candidateId) {
            const defProv = this._providers.get(this.defaultProviderId);
            const defBreaker = this._breakers.get(this.defaultProviderId);
            if (defProv && defBreaker) {
                return { provider: defProv, breaker: defBreaker };
            }
        }
        const first = this._providers.values().next().value as SttProvider | undefined;
        if (first) {
            const breaker = this._breakers.get(first.id);
            if (breaker) return { provider: first, breaker };
        }
        return null;
    }
}
