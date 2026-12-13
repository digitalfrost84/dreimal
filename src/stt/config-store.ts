import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { STT_PROVIDER_CATALOG, type SttRegistry } from './registry.ts';
import type { DictationConfig, OpenAiCompatibleProviderConfig } from './types.ts';

export interface ConfigureSttProviderInput {
    readonly apiKey?: string;
    readonly baseUrl?: string;
    readonly model?: string;
    readonly label?: string;
}

export class SttConfigError extends Error {
    public readonly status: number;
    public readonly code: string;

    public constructor(status: number, code: string, message: string) {
        super(message);
        this.name = 'SttConfigError';
        this.status = status;
        this.code = code;
    }
}

function isLoopbackHost(hostname: string): boolean {
    const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return h === '127.0.0.1' || h === '::1' || h === 'localhost';
}

function validateEndpointUrl(rawUrl: string): { readonly url: string; readonly isLoopback: boolean } {
    const trimmed = rawUrl.trim().replace(/\/+$/, '');
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new SttConfigError(400, 'INVALID_BASE_URL', 'Base URL muss eine gültige http(s)-URL sein');
    }
    const loopback = isLoopbackHost(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
        throw new SttConfigError(
            400,
            'INSECURE_BASE_URL',
            'Remote-Endpunkte müssen https:// nutzen (http:// nur für localhost/127.0.0.1)',
        );
    }
    return { url: trimmed, isLoopback: loopback };
}

function writeFileAtomic0600(targetPath: string, content: string): void {
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
        fs.writeFileSync(fd, content, 'utf8');
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    if (process.platform !== 'win32') {
        fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, targetPath);
}

function hasNonEmptyFile(filePath?: string): boolean {
    if (!filePath) return false;
    try {
        const st = fs.statSync(filePath);
        if (!st.isFile()) return false;
        return fs.readFileSync(filePath, 'utf8').trim().length > 0;
    } catch {
        return false;
    }
}

/**
 * Atomic, write-only persistence manager for in-app STT provider setup.
 *
 * Security invariants:
 *  - API keys are written strictly to 0600 key files alongside the profile config, never to SQLite/event_log/browser.
 *  - Remote endpoints require https:// and a non-empty API key; loopback HTTP permits keyless local servers.
 *  - Failed validation aborts before touching disk or reloading SttRegistry.
 */
export class DictationConfigStore {
    private readonly _configPath: string;
    private readonly _registry: SttRegistry;

    public constructor(options: { readonly configPath: string; readonly registry: SttRegistry }) {
        this._configPath = path.resolve(options.configPath);
        this._registry = options.registry;
    }

    private _keyFilePath(providerId: string): string {
        const dir = path.dirname(this._configPath);
        return path.join(dir, `stt-${providerId}.key`);
    }

    private _readRawConfigObject(): Record<string, unknown> {
        const raw = fs.readFileSync(this._configPath, 'utf8');
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new SttConfigError(500, 'CONFIG_CORRUPT', 'Daemon config file is not a JSON object');
        }
        return parsed as Record<string, unknown>;
    }

    private _persistDictation(nextDictation: DictationConfig): void {
        const doc = this._readRawConfigObject();
        const backupPath = `${this._configPath}.bak-pre-stt-ui`;
        if (!fs.existsSync(backupPath)) {
            try {
                fs.copyFileSync(this._configPath, backupPath);
                if (process.platform !== 'win32') {
                    fs.chmodSync(backupPath, 0o600);
                }
            } catch {
                // non-fatal backup creation
            }
        }
        doc.dictation = nextDictation;
        writeFileAtomic0600(this._configPath, `${JSON.stringify(doc, null, 2)}\n`);
    }

    public configureProvider(providerId: string, input: ConfigureSttProviderInput): DictationConfig {
        const spec = STT_PROVIDER_CATALOG.find((c) => c.id === providerId);
        if (!spec) {
            throw new SttConfigError(400, 'UNKNOWN_PROVIDER', `Unbekannter STT-Anbieter: ${providerId}`);
        }

        const current: DictationConfig = this._registry.getConfigSnapshot() ?? { enabled: true };
        const rawApiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
        const rawBaseUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim() ? input.baseUrl.trim() : undefined;
        const rawModel = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
        const rawLabel = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 64) : undefined;

        if (rawModel && rawModel.length > 128) {
            throw new SttConfigError(400, 'INVALID_MODEL', 'Modellname darf maximal 128 Zeichen lang sein');
        }
        if (rawApiKey.length > 512 || /[\r\n\0]/.test(rawApiKey)) {
            throw new SttConfigError(400, 'INVALID_API_KEY', 'Ungültiges API-Key-Format');
        }

        const keyPath = this._keyFilePath(spec.id);

        if (spec.id === 'elevenlabs') {
            const existingEl = current.providers?.elevenlabs;
            const effectiveKeyPath = existingEl?.apiKeyFile || keyPath;
            const hasKey =
                rawApiKey.length > 0 ||
                hasNonEmptyFile(effectiveKeyPath) ||
                Boolean(existingEl?.apiKeyEnv && process.env[existingEl.apiKeyEnv]?.trim());
            if (!hasKey) {
                throw new SttConfigError(400, 'API_KEY_REQUIRED', 'API-Key für ElevenLabs erforderlich');
            }
            const baseUrl = rawBaseUrl ? validateEndpointUrl(rawBaseUrl).url : existingEl?.baseUrl;

            // Validate before writing key file or config
            if (rawApiKey.length > 0) {
                writeFileAtomic0600(effectiveKeyPath, `${rawApiKey}\n`);
            }

            const nextDictation: DictationConfig = {
                ...current,
                enabled: true,
                defaultProvider: current.defaultProvider || 'elevenlabs',
                defaultLanguage: current.defaultLanguage || 'auto',
                defaultCleanup: current.defaultCleanup || 'clean',
                providers: {
                    ...current.providers,
                    elevenlabs: {
                        ...existingEl,
                        enabled: true,
                        apiKeyFile: effectiveKeyPath,
                        ...(baseUrl ? { baseUrl } : {}),
                        ...(rawModel ? { modelId: rawModel } : {}),
                    },
                },
            };

            this._persistDictation(nextDictation);
            this._registry.reload(nextDictation);
            return nextDictation;
        }

        // OpenAI-compatible provider (preset or local-whisper)
        const existingList = Array.isArray(current.providers?.openaiCompatible)
            ? [...current.providers!.openaiCompatible!]
            : [];
        const existingIdx = existingList.findIndex((e) => e && e.id === spec.id);
        const existingEntry = existingIdx >= 0 ? existingList[existingIdx] : undefined;

        const targetBaseUrl = rawBaseUrl ?? existingEntry?.baseUrl ?? spec.defaultBaseUrl;
        const checkedUrl = validateEndpointUrl(targetBaseUrl);

        const effectiveKeyPath = existingEntry?.apiKeyFile || keyPath;
        const hasKey =
            rawApiKey.length > 0 ||
            hasNonEmptyFile(effectiveKeyPath) ||
            Boolean(existingEntry?.apiKeyEnv && process.env[existingEntry.apiKeyEnv]?.trim());

        if (!checkedUrl.isLoopback && !hasKey) {
            throw new SttConfigError(400, 'API_KEY_REQUIRED', `API-Key für ${spec.label} erforderlich`);
        }

        if (rawApiKey.length > 0) {
            writeFileAtomic0600(effectiveKeyPath, `${rawApiKey}\n`);
        }

        const nextEntry: OpenAiCompatibleProviderConfig = {
            ...(existingEntry ?? { id: spec.id }),
            id: spec.id,
            enabled: true,
            ...(spec.preset ? { preset: spec.preset } : {}),
            ...(rawLabel ? { label: rawLabel } : existingEntry?.label ? { label: existingEntry.label } : {}),
            baseUrl: checkedUrl.url,
            model: rawModel ?? existingEntry?.model ?? spec.defaultModel,
            ...(hasKey ? { apiKeyFile: effectiveKeyPath } : {}),
        };

        if (existingIdx >= 0) {
            existingList[existingIdx] = nextEntry;
        } else {
            existingList.push(nextEntry);
        }

        const nextDictation: DictationConfig = {
            ...current,
            enabled: true,
            defaultProvider: current.defaultProvider || spec.id,
            defaultLanguage: current.defaultLanguage || 'auto',
            defaultCleanup: current.defaultCleanup || 'clean',
            providers: {
                ...current.providers,
                openaiCompatible: existingList,
            },
        };

        this._persistDictation(nextDictation);
        this._registry.reload(nextDictation);
        return nextDictation;
    }

    public removeProvider(providerId: string): DictationConfig {
        const spec = STT_PROVIDER_CATALOG.find((c) => c.id === providerId);
        if (!spec) {
            throw new SttConfigError(400, 'UNKNOWN_PROVIDER', `Unbekannter STT-Anbieter: ${providerId}`);
        }

        const current: DictationConfig = this._registry.getConfigSnapshot() ?? { enabled: false };
        let nextElevenlabs = current.providers?.elevenlabs;
        let nextElevenlabsV3 = current.providers?.elevenlabsV3;
        let nextOai = Array.isArray(current.providers?.openaiCompatible)
            ? [...current.providers!.openaiCompatible!]
            : [];

        const configDir = path.dirname(this._configPath);
        const safeUnlinkKey = (filePath?: string) => {
            if (!filePath) return;
            const resolved = path.resolve(filePath);
            if (path.dirname(resolved) === configDir && path.basename(resolved).startsWith('stt-')) {
                try {
                    fs.unlinkSync(resolved);
                } catch {
                    // already absent
                }
            }
        };

        if (spec.id === 'elevenlabs') {
            safeUnlinkKey(nextElevenlabs?.apiKeyFile);
            safeUnlinkKey(nextElevenlabsV3?.apiKeyFile);
            nextElevenlabs = undefined;
            nextElevenlabsV3 = undefined;
        } else {
            const removed = nextOai.find((e) => e && e.id === spec.id);
            safeUnlinkKey(removed?.apiKeyFile);
            nextOai = nextOai.filter((e) => e && e.id !== spec.id);
        }

        const remainingIds: string[] = [];
        if (nextElevenlabs && nextElevenlabs.enabled !== false) remainingIds.push('elevenlabs');
        for (const e of nextOai) {
            if (e && e.enabled !== false) remainingIds.push(e.id);
        }

        const nextDefault =
            current.defaultProvider && remainingIds.includes(current.defaultProvider)
                ? current.defaultProvider
                : remainingIds[0];

        const nextDictation: DictationConfig = {
            ...current,
            enabled: remainingIds.length > 0,
            defaultProvider: nextDefault,
            providers: {
                ...(nextElevenlabs ? { elevenlabs: nextElevenlabs } : {}),
                ...(nextElevenlabsV3 ? { elevenlabsV3: nextElevenlabsV3 } : {}),
                ...(nextOai.length > 0 ? { openaiCompatible: nextOai } : {}),
            },
        };

        this._persistDictation(nextDictation);
        this._registry.reload(nextDictation);
        return nextDictation;
    }
}
