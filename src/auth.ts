import { createHash, timingSafeEqual } from 'node:crypto';

export type TokenScope = 'webgui' | 'assist' | 'bot';
export type ProfileKind = 'personal' | 'bot';
export type AuthAction = 'health' | 'read' | 'send' | 'media' | 'events' | 'approve';

export interface TokenConfigRecord {
    readonly id: string;
    readonly tokenSha256Hex: string;
    readonly scope: TokenScope;
    readonly revoked?: boolean;
    readonly readAllowlist?: readonly string[];
    readonly sendAllowlist?: readonly string[];
    readonly groupAllowlist?: readonly string[];
}

export interface AuthPrincipal {
    readonly id: string;
    readonly scope: TokenScope;
    readonly readAllowlist: ReadonlySet<string>;
    readonly sendAllowlist: ReadonlySet<string>;
    readonly groupAllowlist: ReadonlySet<string>;
}

export interface AuthConfig {
    readonly profile: string;
    readonly profileKind: ProfileKind;
    readonly tokens: readonly TokenConfigRecord[];
}

export interface ChatContext {
    readonly chatId: string;
    readonly isGroup: boolean;
}

export type AuthDecision =
    | { readonly allowed: true }
    | { readonly allowed: false; readonly status: 401 | 403; readonly code: string; readonly reason: string };

interface CompiledToken {
    readonly hashBytes: Buffer;
    readonly revoked: boolean;
    readonly principal: AuthPrincipal;
}

export class AuthEngine {
    public readonly profile: string;
    public readonly profileKind: ProfileKind;
    private readonly _tokens: readonly CompiledToken[];

    public constructor(config: AuthConfig) {
        this.profile = config.profile;
        this.profileKind = config.profileKind;
        this._tokens = config.tokens.map((t) => {
            const hashBytes = Buffer.from(t.tokenSha256Hex, 'hex');
            if (hashBytes.length !== 32) {
                throw new Error(`Invalid tokenSha256Hex length for token id=${t.id}`);
            }
            return {
                hashBytes,
                revoked: t.revoked === true,
                principal: {
                    id: t.id,
                    scope: t.scope,
                    readAllowlist: new Set(t.readAllowlist ?? []),
                    sendAllowlist: new Set(t.sendAllowlist ?? []),
                    groupAllowlist: new Set(t.groupAllowlist ?? []),
                },
            };
        });
    }

    /**
     * Authenticates an Authorization: Bearer <token> header (or raw token) in constant time.
     */
    public authenticateBearer(authHeader: string | undefined): AuthPrincipal | null {
        if (!authHeader) {
            return null;
        }
        const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
        if (!match || !match[1]) {
            return null;
        }
        return this.authenticateRawToken(match[1]);
    }

    public authenticateRawToken(rawToken: string | undefined): AuthPrincipal | null {
        if (!rawToken || rawToken.length < 8) {
            return null;
        }
        const incomingHash = createHash('sha256').update(rawToken, 'utf8').digest();
        let matched: CompiledToken | null = null;
        // Always scan full token table to avoid timing leaks on index position
        for (const entry of this._tokens) {
            if (timingSafeEqual(incomingHash, entry.hashBytes)) {
                matched = entry;
            }
        }
        if (matched === null || matched.revoked) {
            return null;
        }
        return matched.principal;
    }

    public getPrincipalById(tokenId: string): AuthPrincipal | null {
        for (const entry of this._tokens) {
            if (entry.principal.id === tokenId && !entry.revoked) {
                return entry.principal;
            }
        }
        return null;
    }

    /**
     * Fail-closed authorization predicate for chat-scoped actions.
     */
    public authorizeChatAction(
        principal: AuthPrincipal | null,
        action: Exclude<AuthAction, 'health' | 'approve'>,
        chat: ChatContext,
        hasBoundApproval: boolean = false,
    ): AuthDecision {
        if (principal === null) {
            return { allowed: false, status: 401, code: 'UNAUTHORIZED', reason: 'Missing or invalid Bearer token' };
        }

        if (principal.scope === 'webgui') {
            return { allowed: true };
        }

        if (principal.scope === 'assist') {
            if (action === 'read' || action === 'media' || action === 'events') {
                if (principal.readAllowlist.has(chat.chatId)) {
                    return { allowed: true };
                }
                return {
                    allowed: false,
                    status: 403,
                    code: 'SCOPE_CHAT_NOT_ALLOWLISTED',
                    reason: `assist token cannot ${action} chat ${chat.chatId}`,
                };
            }

            if (action === 'send') {
                if (principal.sendAllowlist.has(chat.chatId) || hasBoundApproval) {
                    return { allowed: true };
                }
                return {
                    allowed: false,
                    status: 403,
                    code: 'APPROVAL_REQUIRED',
                    reason: `assist token requires send_allowlist or bound approval for chat ${chat.chatId}`,
                };
            }
        }

        if (principal.scope === 'bot') {
            // Hard invariant: bot scope can never operate on a personal profile
            if (this.profileKind !== 'bot') {
                return {
                    allowed: false,
                    status: 403,
                    code: 'BOT_SCOPE_FORBIDDEN_ON_PERSONAL_PROFILE',
                    reason: 'bot scope is forbidden on personal profiles',
                };
            }
            if (!chat.isGroup || principal.groupAllowlist.has(chat.chatId)) {
                return { allowed: true };
            }
            return {
                allowed: false,
                status: 403,
                code: 'GROUP_NOT_ALLOWLISTED',
                reason: `bot token is not allowlisted for group ${chat.chatId}`,
            };
        }

        return {
            allowed: false,
            status: 403,
            code: 'UNKNOWN_SCOPE',
            reason: 'Unknown token scope',
        };
    }

    /**
     * Only the human-facing webgui token may mint single-use approval tokens for assist sends.
     */
    public authorizeApprovalMint(principal: AuthPrincipal | null): AuthDecision {
        if (principal === null) {
            return { allowed: false, status: 401, code: 'UNAUTHORIZED', reason: 'Missing or invalid Bearer token' };
        }
        if (principal.scope !== 'webgui') {
            return {
                allowed: false,
                status: 403,
                code: 'APPROVAL_MINT_FORBIDDEN',
                reason: 'Only webgui scope may mint human approval tokens',
            };
        }
        return { allowed: true };
    }

    /**
     * Dictation invariant: only webgui scope may query or stream STT dictation.
     */
    public authorizeDictation(principal: AuthPrincipal | null): AuthDecision {
        if (principal === null) {
            return { allowed: false, status: 401, code: 'UNAUTHORIZED', reason: 'Missing or invalid Bearer token' };
        }
        if (principal.scope !== 'webgui') {
            return {
                allowed: false,
                status: 403,
                code: 'DICTATION_FORBIDDEN',
                reason: 'Dictation requires webgui scope',
            };
        }
        return { allowed: true };
    }

    /**
     * Server-side filter for conversation listings & event streams.
     */
    public canReadChat(principal: AuthPrincipal, chat: ChatContext): boolean {
        return this.authorizeChatAction(principal, 'read', chat).allowed;
    }

    public canReceiveSystemEvent(principal: AuthPrincipal): boolean {
        return principal.scope === 'webgui' || (principal.scope === 'bot' && this.profileKind === 'bot') || principal.scope === 'assist';
    }
}
