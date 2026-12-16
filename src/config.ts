import * as fs from 'node:fs';
import * as path from 'node:path';

import type { AuthConfig, ProfileKind, TokenConfigRecord } from './auth.ts';
import type { FastPredictConfig } from './fast-predict.ts';
import type { DictationConfig } from './stt/types.ts';

export interface DaemonConfig {
    readonly profile: string;
    readonly displayName: string;
    readonly profileKind: ProfileKind;
    readonly host: string;
    readonly port: number;
    readonly profileDir: string;
    readonly passwordFile: string;
    readonly metaDbPath: string;
    readonly runtimeDir: string;
    readonly webDir?: string;
    readonly isOnPrem: boolean;
    readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
    readonly tokens: readonly TokenConfigRecord[];
    readonly dictation?: DictationConfig;
    readonly predict?: FastPredictConfig;
}

function assertPrivateFileMode(filePath: string, label: string): void {
    const st = fs.statSync(filePath);
    if (!st.isFile()) {
        throw new Error(`${label} is not a regular file: ${filePath}`);
    }
    if (process.platform !== 'win32') {
        const mode = st.mode & 0o777;
        if ((mode & 0o077) !== 0) {
            throw new Error(
                `${label} has unsafe permissions 0${mode.toString(8)} (${filePath}); must be 0600 or stricter`,
            );
        }
    }
}

export function loadDaemonConfig(configPath: string): { readonly config: DaemonConfig; readonly password: string } {
    const resolvedConfig = path.resolve(configPath);
    assertPrivateFileMode(resolvedConfig, 'Config file');

    const raw = JSON.parse(fs.readFileSync(resolvedConfig, 'utf8')) as Partial<DaemonConfig>;

    if (!raw.profile || !/^[a-z0-9_-]{1,32}$/.test(raw.profile)) {
        throw new Error('Config field "profile" must match /^[a-z0-9_-]{1,32}$/');
    }
    if (raw.profileKind !== 'personal' && raw.profileKind !== 'bot') {
        throw new Error('Config field "profileKind" must be "personal" or "bot"');
    }
    const host = raw.host ?? '127.0.0.1';
    const port = raw.port ?? 18820;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port: ${String(port)}`);
    }
    if (!raw.profileDir || !raw.passwordFile || !raw.runtimeDir) {
        throw new Error('Config requires profileDir, passwordFile, and runtimeDir');
    }
    if (!Array.isArray(raw.tokens) || raw.tokens.length === 0) {
        throw new Error('Config requires at least one token entry in "tokens"');
    }

    const passwordFile = path.resolve(raw.passwordFile);
    assertPrivateFileMode(passwordFile, 'Password file');
    const password = fs.readFileSync(passwordFile, 'utf8').trim();
    if (password.length < 8) {
        throw new Error('Password file is empty or too short (< 8 chars)');
    }

    const profileDir = path.resolve(raw.profileDir);
    const metaDbPath = path.resolve(raw.metaDbPath ?? path.join(profileDir, 'core-meta.sqlite'));
    const runtimeDir = path.resolve(raw.runtimeDir);
    const webDir = raw.webDir ? path.resolve(raw.webDir) : undefined;
    const configDir = path.dirname(resolvedConfig);
    const dictation = normalizeDictationConfig(raw.dictation, configDir);
    const predict = normalizePredictConfig(raw.predict, configDir);

    const config: DaemonConfig = {
        profile: raw.profile,
        displayName: raw.displayName ?? raw.profile.charAt(0).toUpperCase() + raw.profile.slice(1),
        profileKind: raw.profileKind,
        host,
        port,
        profileDir,
        passwordFile,
        metaDbPath,
        runtimeDir,
        ...(webDir ? { webDir } : {}),
        isOnPrem: raw.isOnPrem === true,
        logLevel: raw.logLevel ?? 'warn',
        tokens: raw.tokens,
        ...(dictation ? { dictation } : {}),
        ...(predict ? { predict } : {}),
    };

    return { config, password };
}

function normalizeDictationConfig(
    raw: DictationConfig | undefined,
    baseDir: string,
): DictationConfig | undefined {
    if (!raw || typeof raw !== 'object') {
        return undefined;
    }
    const resolveOptionalPath = (p?: string): string | undefined =>
        typeof p === 'string' && p.trim().length > 0 ? path.resolve(baseDir, p.trim()) : undefined;

    const normalizeEl = (el: NonNullable<DictationConfig['providers']>['elevenlabs']) =>
        el
            ? {
                  ...el,
                  ...(el.apiKeyFile ? { apiKeyFile: resolveOptionalPath(el.apiKeyFile) } : {}),
              }
            : undefined;

    const elevenlabs = normalizeEl(raw.providers?.elevenlabs);
    const elevenlabsV3 = normalizeEl(raw.providers?.elevenlabsV3);
    const openaiCompatible = Array.isArray(raw.providers?.openaiCompatible)
        ? raw.providers.openaiCompatible.map((entry) => ({
              ...entry,
              ...(entry.apiKeyFile ? { apiKeyFile: resolveOptionalPath(entry.apiKeyFile) } : {}),
          }))
        : undefined;
    const providers =
        elevenlabs || elevenlabsV3 || (openaiCompatible && openaiCompatible.length > 0)
            ? {
                  ...(elevenlabs ? { elevenlabs } : {}),
                  ...(elevenlabsV3 ? { elevenlabsV3 } : {}),
                  ...(openaiCompatible && openaiCompatible.length > 0 ? { openaiCompatible } : {}),
              }
            : undefined;

    return {
        ...raw,
        ...(providers ? { providers } : {}),
    };
}

function normalizePredictConfig(
    raw: FastPredictConfig | undefined,
    baseDir: string,
): FastPredictConfig | undefined {
    if (!raw || typeof raw !== 'object') {
        return undefined;
    }
    const apiKeyFile =
        typeof raw.apiKeyFile === 'string' && raw.apiKeyFile.trim().length > 0
            ? path.resolve(baseDir, raw.apiKeyFile.trim())
            : undefined;
    return {
        ...raw,
        ...(apiKeyFile ? { apiKeyFile } : {}),
    };
}

export function toAuthConfig(cfg: DaemonConfig): AuthConfig {
    return {
        profile: cfg.profile,
        profileKind: cfg.profileKind,
        tokens: cfg.tokens,
    };
}
