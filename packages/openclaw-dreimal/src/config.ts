import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { ThreemaFormattingMode } from './markdown-to-threema.ts';

export type ThreemaCoreMode = 'assist' | 'bot';
export type AccessPolicy = 'allowlist' | 'open' | 'disabled';

export interface ThreemaCoreAccountConfig {
    readonly enabled?: boolean;
    readonly name?: string;
    readonly baseUrl?: string;
    readonly token?: string;
    readonly tokenFile?: string;
    readonly mode?: ThreemaCoreMode;
    readonly dmPolicy?: AccessPolicy;
    readonly allowFrom?: readonly string[];
    readonly groupPolicy?: AccessPolicy;
    readonly groupAllowFrom?: readonly string[];
    readonly requireMention?: boolean;
    readonly mentionPatterns?: readonly string[];
    readonly autoReply?: boolean;
    readonly markReadOnInbound?: boolean;
    readonly textChunkLimit?: number;
    readonly formatting?: ThreemaFormattingMode;
}

export interface ThreemaCoreChannelSection extends ThreemaCoreAccountConfig {
    readonly defaultAccount?: string;
    readonly accounts?: Readonly<Record<string, ThreemaCoreAccountConfig>>;
}

export interface ResolvedThreemaCoreAccount {
    readonly accountId: string;
    readonly name: string;
    readonly enabled: boolean;
    readonly configured: boolean;
    readonly baseUrl: string;
    readonly token: string;
    readonly tokenSource: 'inline' | 'file' | 'none';
    readonly mode: ThreemaCoreMode;
    readonly dmPolicy: AccessPolicy;
    readonly allowFrom: readonly string[];
    readonly groupPolicy: AccessPolicy;
    readonly groupAllowFrom: readonly string[];
    readonly requireMention: boolean;
    readonly mentionPatterns: readonly string[];
    readonly autoReply: boolean;
    readonly markReadOnInbound: boolean;
    readonly textChunkLimit: number;
    readonly formatting: ThreemaFormattingMode;
}

const DEFAULT_ACCOUNT_ID = 'default';
const RAW_THREEMA_ID_RE = /^[A-Z0-9*]{8}$/i;
const CANONICAL_CHAT_RE = /^(contact:[A-Z0-9*]{8}|group:[A-Z0-9*]{8}:[0-9a-f]{16}|group:uid:[0-9]+|conv:[0-9]+)$/;

export function normalizeThreemaTarget(raw: string): string {
    let trimmed = raw.trim();
    if (trimmed.toLowerCase().startsWith('dreimal:')) {
        trimmed = trimmed.slice('dreimal:'.length).trim();
    } else if (trimmed.toLowerCase().startsWith('threema-core:')) {
        trimmed = trimmed.slice('threema-core:'.length).trim();
    } else if (trimmed.toLowerCase().startsWith('threema:')) {
        trimmed = trimmed.slice('threema:'.length).trim();
    }
    if (CANONICAL_CHAT_RE.test(trimmed)) {
        return trimmed;
    }
    if (RAW_THREEMA_ID_RE.test(trimmed)) {
        return `contact:${trimmed.toUpperCase()}`;
    }
    return trimmed;
}

export function isCanonicalThreemaChatId(chatId: string): boolean {
    return CANONICAL_CHAT_RE.test(chatId);
}

function expandHome(p: string): string {
    if (p.startsWith('~/')) {
        return path.join(os.homedir(), p.slice(2));
    }
    return p;
}

function readTokenFromConfig(cfg: ThreemaCoreAccountConfig): { token: string; source: 'inline' | 'file' | 'none' } {
    if (typeof cfg.token === 'string' && cfg.token.trim().length > 0) {
        return { token: cfg.token.trim(), source: 'inline' };
    }
    if (typeof cfg.tokenFile === 'string' && cfg.tokenFile.trim().length > 0) {
        const resolved = path.resolve(expandHome(cfg.tokenFile.trim()));
        try {
            const raw = fs.readFileSync(resolved, 'utf8').trim();
            if (raw.length > 0) {
                return { token: raw, source: 'file' };
            }
        } catch {
            return { token: '', source: 'none' };
        }
    }
    return { token: '', source: 'none' };
}

export function getChannelSection(cfg: Record<string, unknown> | undefined): ThreemaCoreChannelSection {
    const channels = (cfg?.channels ?? {}) as Record<string, unknown>;
    return (channels['dreimal'] ?? channels['threema-core'] ?? {}) as ThreemaCoreChannelSection;
}

export function listThreemaCoreAccountIds(cfg: Record<string, unknown> | undefined): string[] {
    const section = getChannelSection(cfg);
    const named = section.accounts ? Object.keys(section.accounts).filter((k) => k.trim().length > 0) : [];
    if (named.length > 0) {
        return named.sort();
    }
    if (section.baseUrl || section.token || section.tokenFile) {
        return [DEFAULT_ACCOUNT_ID];
    }
    return [];
}

export function resolveDefaultThreemaCoreAccountId(cfg: Record<string, unknown> | undefined): string {
    const section = getChannelSection(cfg);
    if (typeof section.defaultAccount === 'string' && section.defaultAccount.trim().length > 0) {
        return section.defaultAccount.trim();
    }
    const ids = listThreemaCoreAccountIds(cfg);
    return ids[0] ?? DEFAULT_ACCOUNT_ID;
}

export function resolveThreemaCoreAccount(
    cfg: Record<string, unknown> | undefined,
    accountId?: string | null,
): ResolvedThreemaCoreAccount {
    const section = getChannelSection(cfg);
    const id = (accountId && accountId.trim()) || resolveDefaultThreemaCoreAccountId(cfg);
    const acct: ThreemaCoreAccountConfig = section.accounts?.[id] ?? (id === DEFAULT_ACCOUNT_ID ? section : {});

    const baseUrl = (acct.baseUrl ?? section.baseUrl ?? '').trim().replace(/\/+$/, '');
    const tokenRes = readTokenFromConfig({
        token: acct.token ?? section.token,
        tokenFile: acct.tokenFile ?? section.tokenFile,
    });
    const mode: ThreemaCoreMode = acct.mode ?? section.mode ?? 'bot';
    const enabled = (section.enabled ?? true) && (acct.enabled ?? true);
    const configured = baseUrl.length > 0 && tokenRes.token.length >= 8;

    return {
        accountId: id,
        name: acct.name ?? id,
        enabled,
        configured,
        baseUrl,
        token: tokenRes.token,
        tokenSource: tokenRes.source,
        mode,
        dmPolicy: acct.dmPolicy ?? section.dmPolicy ?? 'allowlist',
        allowFrom: (acct.allowFrom ?? section.allowFrom ?? []).map(normalizeThreemaTarget),
        groupPolicy: acct.groupPolicy ?? section.groupPolicy ?? 'allowlist',
        groupAllowFrom: (acct.groupAllowFrom ?? section.groupAllowFrom ?? []).map(normalizeThreemaTarget),
        requireMention: acct.requireMention ?? section.requireMention ?? true,
        mentionPatterns: acct.mentionPatterns ?? section.mentionPatterns ?? [],
        autoReply: acct.autoReply ?? section.autoReply ?? (mode === 'bot'),
        markReadOnInbound: acct.markReadOnInbound ?? section.markReadOnInbound ?? true,
        textChunkLimit: acct.textChunkLimit ?? section.textChunkLimit ?? 3500,
        formatting: acct.formatting ?? section.formatting ?? 'threema',
    };
}

export interface InboundAccessDecision {
    readonly allowed: boolean;
    readonly reason: string;
}

export function evaluateInboundAccess(
    account: ResolvedThreemaCoreAccount,
    input: {
        readonly chatId: string;
        readonly isGroup: boolean;
        readonly senderIdentity?: string;
        readonly text: string;
    },
): InboundAccessDecision {
    const normalizedChat = normalizeThreemaTarget(input.chatId);
    const normalizedSender = input.senderIdentity ? normalizeThreemaTarget(input.senderIdentity) : undefined;

    if (!account.autoReply) {
        return { allowed: false, reason: 'autoReply_disabled' };
    }

    if (!input.isGroup) {
        if (account.dmPolicy === 'disabled') {
            return { allowed: false, reason: 'dm_disabled' };
        }
        if (account.dmPolicy === 'allowlist') {
            const ok =
                account.allowFrom.includes('*') ||
                account.allowFrom.includes(normalizedChat) ||
                (normalizedSender !== undefined && account.allowFrom.includes(normalizedSender));
            if (!ok) {
                return { allowed: false, reason: 'dm_not_allowlisted' };
            }
        }
        return { allowed: true, reason: 'dm_allowed' };
    }

    // Group chat access
    if (account.groupPolicy === 'disabled') {
        return { allowed: false, reason: 'group_disabled' };
    }
    if (account.groupPolicy === 'allowlist') {
        const ok =
            account.groupAllowFrom.includes('*') ||
            account.groupAllowFrom.includes(normalizedChat);
        if (!ok) {
            return { allowed: false, reason: 'group_not_allowlisted' };
        }
    }

    if (account.requireMention) {
        const patterns = account.mentionPatterns.length > 0 ? account.mentionPatterns : [`@${account.name}`, account.name];
        const lowerText = input.text.toLowerCase();
        const mentioned = patterns.some((pat) => {
            const p = pat.trim();
            if (!p) return false;
            if (p.startsWith('/') && p.endsWith('/') && p.length > 2) {
                try {
                    return new RegExp(p.slice(1, -1), 'i').test(input.text);
                } catch {
                    return false;
                }
            }
            return lowerText.includes(p.toLowerCase());
        });
        if (!mentioned) {
            return { allowed: false, reason: 'group_mention_required' };
        }
    }

    return { allowed: true, reason: 'group_allowed' };
}
