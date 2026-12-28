import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { WebSocket, WebSocketServer } from 'ws';

import type { AuthEngine, AuthPrincipal } from './auth.ts';
import {
    computeFilePayloadHash,
    computeSendPayloadHash,
    type CoreMetaStore,
    type StoredEvent,
    type UiColorScheme,
    type UiDictationCleanup,
    type UiDictationLanguage,
    type UiWordPredictReplyBackend,
    type UiWordPredictSensitivity,
} from './meta-store.ts';
import {
    isValidChatId,
    isValidMessageId,
    type RuntimeEvent,
    type ThreemaRuntime,
} from './runtime-types.ts';
import { type DictationConfigStore, SttConfigError } from './stt/config-store.ts';
import type { DictationRelay } from './stt/relay.ts';
import { SttRegistry } from './stt/registry.ts';
import { STT_AUDIO_CONTRACT } from './stt/types.ts';
import { BaseWordPredictService } from './base-word-predict.ts';
import { FastApiPredictService } from './fast-predict.ts';
import { LinkPreviewService, validatePreviewTargetUrl } from './link-preview.ts';
import { LocalPredictService } from './local-predict.ts';
import { MessageHistoryCache } from './message-cache.ts';

export interface ThreemaCoreServerOptions {
    readonly host: string;
    readonly port: number;
    readonly auth: AuthEngine;
    readonly meta: CoreMetaStore;
    readonly runtime: ThreemaRuntime;
    readonly dictation?: DictationRelay;
    readonly dictationConfigStore?: DictationConfigStore;
    readonly webDir?: string;
    readonly displayName?: string;
    readonly maxBodyBytes?: number;
    readonly maxWsQueue?: number;
    readonly sendTimeoutMs?: number;
    readonly linkPreview?: LinkPreviewService;
    readonly fastPredict?: FastApiPredictService;
    readonly baseWordPredict?: BaseWordPredictService;
    readonly localPredict?: LocalPredictService;
    readonly predictDisabled?: boolean;
    readonly logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

interface WsSubscriber {
    readonly ws: WebSocket;
    readonly principal: AuthPrincipal;
    readonly queue: string[];
    flushing: boolean;
}

const MAX_TEXT_LENGTH = 32_768;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_FILE_JSON_BYTES = 36 * 1024 * 1024;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 32;
const MAX_STATIC_CACHE_ENTRIES = 256;
const MIN_COMPRESS_STATIC_BYTES = 512;
const MIN_COMPRESS_JSON_BYTES = 1024;

interface CachedStaticAsset {
    readonly dev: number;
    readonly ino: number;
    readonly mtimeMs: number;
    readonly size: number;
    readonly etag: string;
    readonly raw: Buffer;
    br?: Buffer;
    gzip?: Buffer;
}

function isCompressibleContentType(contentType: string): boolean {
    return (
        contentType.startsWith('text/') ||
        contentType.startsWith('application/javascript') ||
        contentType.startsWith('application/json') ||
        contentType.startsWith('application/manifest+json') ||
        contentType.startsWith('image/svg+xml')
    );
}

function negotiateEncoding(req: http.IncomingMessage): 'br' | 'gzip' | null {
    const header = req.headers['accept-encoding'];
    if (typeof header !== 'string' || header.length === 0) return null;
    const lower = header.toLowerCase();
    // Respect explicit q=0 exclusions while preferring Brotli over gzip
    const hasEnc = (name: string): boolean => {
        const re = new RegExp(`(?:^|,)\\s*${name}(?:\\s*;\\s*q=([0-9.]+))?\\s*(?:,|$)`);
        const m = re.exec(lower);
        if (!m) return false;
        if (m[1] !== undefined && Number(m[1]) === 0) return false;
        return true;
    };
    if (hasEnc('br')) return 'br';
    if (hasEnc('gzip')) return 'gzip';
    return null;
}

function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
    if (!header) return false;
    const trimmed = header.trim();
    if (trimmed === '*') return true;
    for (const part of trimmed.split(',')) {
        const token = part.trim().replace(/^W\//, '');
        if (token === etag) return true;
    }
    return false;
}

function computeWeakFreeEtag(buf: Buffer): string {
    return `"${createHash('sha256').update(buf).digest('hex').slice(0, 16)}"`;
}

const STATIC_ASSETS: Record<
    string,
    {
        readonly file: string;
        readonly contentType: string;
        readonly cacheControl?: string;
        readonly csp?: string;
        readonly extraHeaders?: Record<string, string>;
    }
> = {
    '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
    '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
    '/share': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
    '/share/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
    '/tokens.css': { file: 'tokens.css', contentType: 'text/css; charset=utf-8' },
    '/app.css': { file: 'app.css', contentType: 'text/css; charset=utf-8' },
    '/app.js': { file: 'app.js', contentType: 'application/javascript; charset=utf-8' },
    '/session-boot.js': { file: 'session-boot.js', contentType: 'application/javascript; charset=utf-8' },
    '/message-history.js': { file: 'message-history.js', contentType: 'application/javascript; charset=utf-8' },
    '/dictation.js': { file: 'dictation.js', contentType: 'application/javascript; charset=utf-8' },
    '/dictation-worklet.js': { file: 'dictation-worklet.js', contentType: 'application/javascript; charset=utf-8' },
    '/word-predict.js': { file: 'word-predict.js', contentType: 'application/javascript; charset=utf-8' },
    '/word-predict-prose.js': { file: 'word-predict-prose.js', contentType: 'application/javascript; charset=utf-8' },
    '/word-predict-worker.js': {
        file: 'word-predict-worker.js',
        contentType: 'application/javascript; charset=utf-8',
        csp: [
            "default-src 'none'",
            "script-src 'self' 'wasm-unsafe-eval'",
            "connect-src 'self'",
            "worker-src 'none'",
            "object-src 'none'",
            "base-uri 'none'",
            "frame-ancestors 'none'",
            "form-action 'none'",
        ].join('; '),
    },
    '/word-predict/word-predict.wasm': {
        file: 'word-predict/word-predict.wasm',
        contentType: 'application/wasm',
        cacheControl: 'public, max-age=31536000, immutable',
    },
    '/word-predict/web-prior-en-de.piwp': {
        file: 'word-predict/web-prior-en-de.piwp',
        contentType: 'application/octet-stream',
        cacheControl: 'public, max-age=31536000, immutable',
    },
    '/theme-init.js': { file: 'theme-init.js', contentType: 'application/javascript; charset=utf-8' },
    '/emojis.js': { file: 'emojis.js', contentType: 'application/javascript; charset=utf-8' },
    '/emoji-render.js': { file: 'emoji-render.js', contentType: 'application/javascript; charset=utf-8' },
    '/text-format.js': { file: 'text-format.js', contentType: 'application/javascript; charset=utf-8' },
    '/clean-links.js': { file: 'clean-links.js', contentType: 'application/javascript; charset=utf-8' },
    '/clean-urls-rules.js': { file: 'clean-urls-rules.js', contentType: 'application/javascript; charset=utf-8' },
    '/link-preview-client.js': { file: 'link-preview-client.js', contentType: 'application/javascript; charset=utf-8' },
    '/share-target.js': { file: 'share-target.js', contentType: 'application/javascript; charset=utf-8' },
    '/message-preview.js': { file: 'message-preview.js', contentType: 'application/javascript; charset=utf-8' },
    '/message-actions.js': { file: 'message-actions.js', contentType: 'application/javascript; charset=utf-8' },
    '/media-composer.js': { file: 'media-composer.js', contentType: 'application/javascript; charset=utf-8' },
    '/chat-actions.js': { file: 'chat-actions.js', contentType: 'application/javascript; charset=utf-8' },
    '/manage-dialogs.js': { file: 'manage-dialogs.js', contentType: 'application/javascript; charset=utf-8' },
    '/doodle.svg': { file: 'doodle.svg', contentType: 'image/svg+xml; charset=utf-8' },
    '/doodle-dark.svg': { file: 'doodle-dark.svg', contentType: 'image/svg+xml; charset=utf-8' },
    '/favicon.svg': { file: 'favicon.svg', contentType: 'image/svg+xml; charset=utf-8' },
    '/manifest.webmanifest': { file: 'manifest.webmanifest', contentType: 'application/manifest+json; charset=utf-8' },
    '/themes/registry.json': { file: 'themes/registry.json', contentType: 'application/json; charset=utf-8' },
    '/sw.js': {
        file: 'sw.js',
        contentType: 'application/javascript; charset=utf-8',
        extraHeaders: { 'service-worker-allowed': '/' },
    },
    '/icon-192.png': { file: 'icon-192.png', contentType: 'image/png' },
    '/icon-512.png': { file: 'icon-512.png', contentType: 'image/png' },
    '/icon-maskable-192.png': { file: 'icon-maskable-192.png', contentType: 'image/png' },
    '/icon-maskable-512.png': { file: 'icon-maskable-512.png', contentType: 'image/png' },
    '/apple-touch-icon.png': { file: 'apple-touch-icon.png', contentType: 'image/png' },
};

const TWEMOJI_SVG_DIR: string | null = (() => {
    try {
        return path.dirname(fileURLToPath(import.meta.resolve('@twemoji/svg/package.json')));
    } catch {
        return null;
    }
})();

interface ResolvedStaticAsset {
    readonly file: string;
    readonly contentType: string;
    readonly rootDir?: string;
    readonly cacheControl?: string;
    readonly csp?: string;
    readonly extraHeaders?: Record<string, string>;
}

function resolveDynamicStaticAsset(pathname: string): ResolvedStaticAsset | undefined {
    const themeMatch = /^\/themes\/([a-z0-9-]+)\.css$/.exec(pathname);
    if (themeMatch) {
        return {
            file: path.join('themes', `${themeMatch[1]!}.css`),
            contentType: 'text/css; charset=utf-8',
        };
    }
    const fontMatch = /^\/fonts\/([a-z0-9-]+(?:\.[a-z0-9-]+)*)\.(css|woff2|txt)$/.exec(pathname);
    if (fontMatch) {
        const ext = fontMatch[2]!;
        const contentType =
            ext === 'woff2'
                ? 'font/woff2'
                : ext === 'css'
                  ? 'text/css; charset=utf-8'
                  : 'text/plain; charset=utf-8';
        return {
            file: path.join('fonts', `${fontMatch[1]!}.${ext}`),
            contentType,
            cacheControl: ext === 'woff2' ? 'public, max-age=31536000, immutable' : 'no-cache',
        };
    }
    const twemojiMatch = /^\/emoji\/twemoji\/([0-9a-f]{2,6}(?:-[0-9a-f]{2,6}){0,10})\.svg$/.exec(pathname);
    if (twemojiMatch && TWEMOJI_SVG_DIR !== null) {
        const codepoint = twemojiMatch[1]!;
        let file = `${codepoint}.svg`;
        if (!fs.existsSync(path.join(TWEMOJI_SVG_DIR, file)) && codepoint.includes('-fe0f')) {
            const stripped = codepoint
                .split('-')
                .filter((part) => part !== 'fe0f')
                .join('-');
            if (stripped.length > 0 && fs.existsSync(path.join(TWEMOJI_SVG_DIR, `${stripped}.svg`))) {
                file = `${stripped}.svg`;
            }
        }
        return {
            rootDir: TWEMOJI_SVG_DIR,
            file,
            contentType: 'image/svg+xml; charset=utf-8',
            cacheControl: 'public, max-age=31536000, immutable',
            csp: "default-src 'none'; sandbox",
        };
    }
    return undefined;
}

const WEBGUI_CSP = [
    "default-src 'none'",
    "script-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self' ws: wss:",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "require-trusted-types-for 'script'",
    'trusted-types threema-sw threema-worklet threema-predict',
].join('; ');

function baseSecurityHeaders(): Record<string, string> {
    return {
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-resource-policy': 'same-origin',
        'permissions-policy': 'camera=(), geolocation=(), microphone=(), focus-without-user-activation=()',
        vary: 'Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site',
    };
}

function isRequestHttps(req: http.IncomingMessage): boolean {
    const xfp = req.headers['x-forwarded-proto'];
    if (typeof xfp === 'string' && xfp.split(',')[0]?.trim().toLowerCase() === 'https') {
        return true;
    }
    return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

function parseCookies(cookieHeader: string | undefined): Map<string, string> {
    const map = new Map<string, string>();
    if (!cookieHeader) return map;
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) map.set(k, v);
    }
    return map;
}

function isCrossSiteBlocked(req: http.IncomingMessage, isStaticAssetGet: boolean): boolean {
    const site = req.headers['sec-fetch-site'];
    if (typeof site !== 'string' || site.length === 0) {
        return false; // Non-browser clients (OpenClaw, curl, Node)
    }
    if (site === 'same-origin' || site === 'none') {
        return false;
    }
    const mode = req.headers['sec-fetch-mode'];
    const dest = req.headers['sec-fetch-dest'];
    if (
        isStaticAssetGet &&
        req.method === 'GET' &&
        mode === 'navigate' &&
        dest !== 'object' &&
        dest !== 'embed'
    ) {
        return false;
    }
    return true;
}

const PLAYABLE_EXT_CONTENT_TYPES: Readonly<Record<string, string>> = {
    mp3: 'audio/mpeg',
    mpga: 'audio/mpeg',
    mp2: 'audio/mpeg',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    wav: 'audio/wav',
    wave: 'audio/wav',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    opus: 'audio/ogg',
    flac: 'audio/flac',
    weba: 'audio/webm',
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    webm: 'video/webm',
    ogv: 'video/ogg',
};

export function inferPlayableMediaContentType(declaredMediaType?: string, fileName?: string): string {
    const cleanDeclared = typeof declaredMediaType === 'string' ? declaredMediaType.trim() : '';
    const baseMime = cleanDeclared.split(';')[0]?.trim().toLowerCase() ?? '';
    if (cleanDeclared && baseMime !== 'application/octet-stream' && baseMime !== 'binary/octet-stream') {
        return cleanDeclared;
    }
    if (typeof fileName === 'string') {
        const trimmed = fileName.trim();
        const dot = trimmed.lastIndexOf('.');
        if (dot >= 0 && dot < trimmed.length - 1) {
            const ext = trimmed.slice(dot + 1).toLowerCase();
            const mapped = PLAYABLE_EXT_CONTENT_TYPES[ext];
            if (mapped) return mapped;
        }
    }
    return cleanDeclared || 'application/octet-stream';
}

export type ByteRangeParseResult =
    | { readonly kind: 'none' }
    | { readonly kind: 'unsatisfiable' }
    | { readonly kind: 'ok'; readonly start: number; readonly end: number };

export function parseSingleByteRange(rangeHeader: string | undefined, totalLength: number): ByteRangeParseResult {
    if (typeof rangeHeader !== 'string') return { kind: 'none' };
    const trimmed = rangeHeader.trim();
    if (!trimmed.toLowerCase().startsWith('bytes=')) return { kind: 'none' };
    const spec = trimmed.slice(6).trim();
    // Multi-range requests fall back to full 200 per RFC 9110 §14.2
    if (!spec || spec.includes(',')) return { kind: 'none' };
    const match = /^(\d*)-(\d*)$/.exec(spec);
    if (!match) return { kind: 'none' };
    const [, startRaw, endRaw] = match;
    if (!startRaw && !endRaw) return { kind: 'none' };
    if (totalLength <= 0) return { kind: 'unsatisfiable' };

    if (!startRaw && endRaw) {
        const suffixLen = Number(endRaw);
        if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return { kind: 'unsatisfiable' };
        const start = Math.max(0, totalLength - suffixLen);
        return { kind: 'ok', start, end: totalLength - 1 };
    }

    const start = Number(startRaw);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalLength) {
        return { kind: 'unsatisfiable' };
    }
    if (!endRaw) {
        return { kind: 'ok', start, end: totalLength - 1 };
    }
    const requestedEnd = Number(endRaw);
    if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
        return { kind: 'unsatisfiable' };
    }
    return { kind: 'ok', start, end: Math.min(totalLength - 1, requestedEnd) };
}

export function buildContentDisposition(disposition: 'inline' | 'attachment', fileName?: string): string | null {
    const raw = typeof fileName === 'string' ? fileName : '';
    const cleaned = raw.replace(/[\x00-\x1f\x7f/\\]/g, '_').trim();
    if (!cleaned) {
        return disposition === 'attachment' ? 'attachment' : null;
    }
    const cleanUnicode = /^\.+$/.test(cleaned) ? 'attachment' : cleaned;
    const asciiCandidate = cleanUnicode
        .replace(/[\u2013\u2014]/g, '-')
        .replace(/["\\;]|[^\x20-\x7e]/g, '_')
        .trim();
    const asciiFallback = !asciiCandidate || /^\.+$/.test(asciiCandidate) ? 'attachment' : asciiCandidate;
    const encodedUtf8 = encodeURIComponent(cleanUnicode).replace(
        /['()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string | string[]> = {}): void {
    const raw = JSON.stringify(body);
    res.writeHead(status, {
        ...baseSecurityHeaders(),
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(raw),
        ...extraHeaders,
    });
    res.end(raw);
}

function sendCompressedJson(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    body: unknown,
    extraHeaders: Record<string, string | string[]> = {},
): void {
    const rawBuf = Buffer.from(JSON.stringify(body), 'utf8');
    const enc = rawBuf.length >= MIN_COMPRESS_JSON_BYTES ? negotiateEncoding(req) : null;
    if (enc === 'br') {
        const compressed = brotliCompressSync(rawBuf, {
            params: {
                [zlibConstants.BROTLI_PARAM_QUALITY]: 1,
                [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            },
        });
        res.writeHead(status, {
            ...baseSecurityHeaders(),
            vary: 'Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Accept-Encoding',
            'content-type': 'application/json; charset=utf-8',
            'content-encoding': 'br',
            'cache-control': 'no-store',
            'content-length': compressed.length,
            ...extraHeaders,
        });
        res.end(compressed);
        return;
    }
    if (enc === 'gzip') {
        const compressed = gzipSync(rawBuf, { level: 1 });
        res.writeHead(status, {
            ...baseSecurityHeaders(),
            vary: 'Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Accept-Encoding',
            'content-type': 'application/json; charset=utf-8',
            'content-encoding': 'gzip',
            'cache-control': 'no-store',
            'content-length': compressed.length,
            ...extraHeaders,
        });
        res.end(compressed);
        return;
    }
    res.writeHead(status, {
        ...baseSecurityHeaders(),
        vary: 'Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Accept-Encoding',
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': rawBuf.length,
        ...extraHeaders,
    });
    res.end(rawBuf);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        total += buf.length;
        if (total > maxBytes) {
            throw Object.assign(new Error('Request body too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' });
        }
        chunks.push(buf);
    }
    if (total === 0) {
        return {};
    }
    try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw Object.assign(new Error('JSON body must be an object'), { status: 400, code: 'INVALID_JSON' });
        }
        return parsed as Record<string, unknown>;
    } catch (err) {
        if (typeof err === 'object' && err !== null && 'status' in err) {
            throw err;
        }
        throw Object.assign(new Error('Invalid JSON body'), { status: 400, code: 'INVALID_JSON' });
    }
}

function extractWsToken(req: http.IncomingMessage): { token?: string; selectedProtocol?: string } {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string') {
        const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
        if (m && m[1]) {
            return { token: m[1] };
        }
    }
    const protoHeader = req.headers['sec-websocket-protocol'];
    if (typeof protoHeader === 'string') {
        const parts = protoHeader.split(',').map((s) => s.trim());
        const bearerPart = parts.find((p) => p.startsWith('bearer.'));
        if (bearerPart) {
            return {
                token: bearerPart.slice('bearer.'.length),
                selectedProtocol: parts.includes('dreimal.v1')
                    ? 'dreimal.v1'
                    : parts.includes('threema-core.v1')
                      ? 'threema-core.v1'
                      : undefined,
            };
        }
    }
    return {};
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(Object.assign(new Error(`${label} timed out after ${timeoutMs}ms`), { code: 'TIMEOUT' }));
        }, timeoutMs);
        promise.then(
            (val) => {
                clearTimeout(timer);
                resolve(val);
            },
            (err) => {
                clearTimeout(timer);
                reject(err);
            },
        );
    });
}

export class ThreemaCoreServer {
    private readonly _host: string;
    private readonly _port: number;
    private readonly _auth: AuthEngine;
    private readonly _meta: CoreMetaStore;
    private readonly _runtime: ThreemaRuntime;
    private readonly _messageCache: MessageHistoryCache;
    private readonly _dictation?: DictationRelay;
    private readonly _dictationConfigStore?: DictationConfigStore;
    private readonly _webDir?: string;
    private readonly _validThemes: ReadonlySet<string>;
    private readonly _validFonts: ReadonlySet<string>;
    private readonly _displayName: string;
    private readonly _maxBodyBytes: number;
    private readonly _maxWsQueue: number;
    private readonly _sendTimeoutMs: number;
    private readonly _linkPreview: LinkPreviewService;
    private readonly _fastPredict: FastApiPredictService;
    private readonly _baseWordPredict: BaseWordPredictService;
    private readonly _localPredict: LocalPredictService;
    private readonly _predictDisabled: boolean;
    private readonly _log: Pick<Console, 'info' | 'warn' | 'error'>;
    private readonly _startedAtMs = Date.now();
    private readonly _staticCache = new Map<string, CachedStaticAsset>();
    private readonly _mediaStreamCache = new Map<
        string,
        { readonly buf: Buffer; readonly mediaType: string; readonly fileName?: string; expiresAt: number }
    >();
    private _mediaStreamCacheBytes = 0;
    private readonly _subscribers = new Set<WsSubscriber>();
    private readonly _server: http.Server;
    private readonly _wss: WebSocketServer;
    private readonly _dictationWss: WebSocketServer;
    private _unsubscribeRuntime?: () => void;

    public constructor(options: ThreemaCoreServerOptions) {
        this._host = options.host;
        this._port = options.port;
        this._auth = options.auth;
        this._meta = options.meta;
        this._runtime = options.runtime;
        this._messageCache = new MessageHistoryCache(this._runtime);
        this._dictation = options.dictation;
        this._dictationConfigStore = options.dictationConfigStore;
        this._webDir = options.webDir ? path.resolve(options.webDir) : undefined;
        const reg = this._loadUiRegistry(this._webDir);
        this._validThemes = reg.themes;
        this._validFonts = reg.fonts;
        this._displayName = options.displayName ?? options.auth.profile;
        this._maxBodyBytes = options.maxBodyBytes ?? 256 * 1024;
        this._maxWsQueue = options.maxWsQueue ?? 256;
        this._sendTimeoutMs = options.sendTimeoutMs ?? 15_000;
        this._linkPreview = options.linkPreview ?? new LinkPreviewService();
        this._log = options.logger ?? console;
        this._fastPredict = options.fastPredict ?? new FastApiPredictService(undefined, this._log);
        this._baseWordPredict = options.baseWordPredict ?? new BaseWordPredictService({ logger: this._log });
        this._localPredict = options.localPredict ?? new LocalPredictService({ logger: this._log });
        this._predictDisabled = options.predictDisabled !== false;

        this._server = http.createServer((req, res) => {
            void this._handleHttp(req, res).catch((err: unknown) => {
                const status =
                    typeof err === 'object' && err !== null && 'status' in err && typeof (err as { status: unknown }).status === 'number'
                        ? (err as { status: number }).status
                        : 500;
                const code =
                    typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code: unknown }).code === 'string'
                        ? (err as { code: string }).code
                        : 'INTERNAL_ERROR';
                const message = err instanceof Error ? err.message : 'Internal server error';
                if (status >= 500) {
                    this._log.error(`[http] ${code}: ${message}`);
                }
                if (!res.headersSent) {
                    sendJson(res, status, { error: { code, message } });
                }
            });
        });

        this._wss = new WebSocketServer({
            noServer: true,
            handleProtocols: (protocols) =>
                protocols.has('dreimal.v1')
                    ? 'dreimal.v1'
                    : protocols.has('threema-core.v1')
                      ? 'threema-core.v1'
                      : false,
        });

        this._dictationWss = new WebSocketServer({
            noServer: true,
            maxPayload: 128 * 1024,
        });

        this._server.on('upgrade', (req, socket, head) => {
            void this._handleUpgrade(req, socket, head);
        });

        this._unsubscribeRuntime = this._runtime.onEvent((ev) => {
            this._ingestRuntimeEvent(ev);
        });
    }

    public async start(): Promise<{ host: string; port: number }> {
        const recovered = this._meta.recoverInFlight();
        if (recovered > 0) {
            this._log.warn(`[meta] Recovered ${recovered} in-flight outbound idempotency rows -> unknown`);
        }

        await new Promise<void>((resolve, reject) => {
            this._server.once('error', reject);
            this._server.listen(this._port, this._host, () => {
                this._server.off('error', reject);
                resolve();
            });
        });

        const addr = this._server.address() as AddressInfo;
        return { host: addr.address, port: addr.port };
    }

    public async close(): Promise<void> {
        this._unsubscribeRuntime?.();
        this._unsubscribeRuntime = undefined;
        this._mediaStreamCache.clear();
        this._mediaStreamCacheBytes = 0;
        this._messageCache.close();
        this._fastPredict.close();
        this._baseWordPredict.close();

        for (const sub of this._subscribers) {
            try {
                sub.ws.close(1001, 'server_shutdown');
            } catch {
                // ignore
            }
        }
        this._subscribers.clear();

        this._dictation?.closeAll();

        await new Promise<void>((resolve) => this._dictationWss.close(() => resolve()));
        await new Promise<void>((resolve) => this._wss.close(() => resolve()));
        await new Promise<void>((resolve) => this._server.close(() => resolve()));
    }

    private _ingestRuntimeEvent(ev: RuntimeEvent): void {
        try {
            if (ev.chatId) {
                if (ev.type === 'message.deleted') {
                    const msgId = typeof ev.payload.messageId === 'string' ? ev.payload.messageId : undefined;
                    if (msgId) {
                        this._messageCache.removeMessage(ev.chatId, msgId);
                        const mKey = `${ev.chatId}\x1f${msgId}`;
                        const cachedMedia = this._mediaStreamCache.get(mKey);
                        if (cachedMedia) {
                            this._mediaStreamCacheBytes = Math.max(0, this._mediaStreamCacheBytes - cachedMedia.buf.length);
                            this._mediaStreamCache.delete(mKey);
                        }
                    } else {
                        this._messageCache.invalidate(ev.chatId);
                    }
                } else if (ev.type === 'message.updated') {
                    this._messageCache.invalidate(ev.chatId);
                }
            }
            const stored = this._meta.appendEvent({
                type: ev.type,
                chatId: ev.chatId ?? null,
                dedupeKey: ev.dedupeKey,
                payload: ev.payload,
            });
            if (stored !== null) {
                this._broadcastEvent(stored);
            }
        } catch (err) {
            this._log.error('[events] Failed to persist runtime event:', err);
        }
    }

    private _broadcastEvent(ev: StoredEvent): void {
        for (const sub of this._subscribers) {
            if (!this._isEventVisibleTo(sub.principal, ev)) {
                continue;
            }
            this._enqueueWs(sub, JSON.stringify(ev));
        }
    }

    private _loadStaticAssetCached(fullPath: string): CachedStaticAsset | null {
        let fd: number;
        try {
            fd = fs.openSync(fullPath, 'r');
        } catch {
            this._staticCache.delete(fullPath);
            return null;
        }
        try {
            const st = fs.fstatSync(fd);
            if (!st.isFile()) {
                this._staticCache.delete(fullPath);
                return null;
            }
            const existing = this._staticCache.get(fullPath);
            if (
                existing &&
                existing.dev === st.dev &&
                existing.ino === st.ino &&
                existing.mtimeMs === st.mtimeMs &&
                existing.size === st.size
            ) {
                return existing;
            }
            const raw = fs.readFileSync(fd);
            const entry: CachedStaticAsset = {
                dev: st.dev,
                ino: st.ino,
                mtimeMs: st.mtimeMs,
                size: st.size,
                etag: computeWeakFreeEtag(raw),
                raw,
            };
            if (this._staticCache.size >= MAX_STATIC_CACHE_ENTRIES && !this._staticCache.has(fullPath)) {
                const oldestKey = this._staticCache.keys().next().value;
                if (oldestKey !== undefined) {
                    this._staticCache.delete(oldestKey);
                }
            }
            this._staticCache.set(fullPath, entry);
            return entry;
        } finally {
            fs.closeSync(fd);
        }
    }

    private _loadUiRegistry(webDir?: string): { themes: Set<string>; fonts: Set<string> } {
        const themes = new Set<string>(['threema']);
        const fonts = new Set<string>(['system']);
        if (!webDir) return { themes, fonts };
        try {
            const raw = fs.readFileSync(path.join(webDir, 'themes', 'registry.json'), 'utf8');
            const parsed = JSON.parse(raw) as {
                themes?: Array<{ id?: unknown }>;
                fonts?: Array<{ id?: unknown }>;
            };
            for (const t of parsed.themes ?? []) {
                if (typeof t.id === 'string' && /^[a-z0-9-]+$/.test(t.id)) themes.add(t.id);
            }
            for (const f of parsed.fonts ?? []) {
                if (typeof f.id === 'string' && /^[a-z0-9-]+$/.test(f.id)) fonts.add(f.id);
            }
        } catch {
            // Fall back to safe defaults if registry is absent
        }
        return { themes, fonts };
    }

    private _isEventVisibleTo(principal: AuthPrincipal, ev: StoredEvent): boolean {
        if (ev.type === 'ui.prefs.updated' || ev.type === 'message.star.updated') {
            return principal.scope === 'webgui';
        }
        if (ev.chatId === null) {
            return this._auth.canReceiveSystemEvent(principal);
        }
        const isGroup = ev.chatId.startsWith('group:');
        return this._auth.authorizeChatAction(principal, 'events', { chatId: ev.chatId, isGroup }).allowed;
    }

    private _enqueueWs(sub: WsSubscriber, frame: string): void {
        if (sub.ws.readyState !== WebSocket.OPEN) {
            return;
        }
        if (sub.queue.length >= this._maxWsQueue) {
            sub.ws.close(4008, 'slow_consumer');
            this._subscribers.delete(sub);
            return;
        }
        sub.queue.push(frame);
        if (!sub.flushing) {
            this._flushWs(sub);
        }
    }

    private _flushWs(sub: WsSubscriber): void {
        if (sub.ws.readyState !== WebSocket.OPEN) {
            sub.flushing = false;
            return;
        }
        const next = sub.queue.shift();
        if (next === undefined) {
            sub.flushing = false;
            return;
        }
        sub.flushing = true;
        sub.ws.send(next, (err) => {
            if (err) {
                sub.flushing = false;
                this._subscribers.delete(sub);
                return;
            }
            setImmediate(() => this._flushWs(sub));
        });
    }

    private _authenticateRequest(req: http.IncomingMessage): AuthPrincipal | null {
        const bearer = this._auth.authenticateBearer(req.headers.authorization);
        if (bearer !== null) {
            return bearer;
        }
        return this._authenticateSessionCookie(req);
    }

    private _buildSessionCookie(req: http.IncomingMessage, sid: string): string {
        const https = isRequestHttps(req);
        const cookieName = https ? '__Host-threema_session' : 'threema_session';
        return [
            `${cookieName}=${sid}`,
            'Path=/',
            'HttpOnly',
            'SameSite=Strict',
            `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
            ...(https ? ['Secure'] : []),
        ].join('; ');
    }

    private _lookupSessionCookie(
        req: http.IncomingMessage,
    ): { readonly principal: AuthPrincipal; readonly sid: string; readonly refreshed: boolean } | null {
        const cookies = parseCookies(req.headers.cookie);
        const sid = cookies.get('__Host-threema_session') ?? cookies.get('threema_session');
        if (!sid) {
            return null;
        }
        const found = this._meta.lookupWebSession(sid, SESSION_TTL_MS);
        if (!found) {
            return null;
        }
        const principal = this._auth.getPrincipalById(found.tokenId);
        if (principal === null || principal.scope !== 'webgui') {
            this._meta.deleteWebSession(sid);
            return null;
        }
        return { principal, sid, refreshed: found.refreshed };
    }

    private _authenticateSessionCookie(req: http.IncomingMessage): AuthPrincipal | null {
        return this._lookupSessionCookie(req)?.principal ?? null;
    }

    private _createWebSession(principal: AuthPrincipal): string {
        return this._meta.createWebSession(principal.id, SESSION_TTL_MS, MAX_SESSIONS).sid;
    }

    private async _handleUpgrade(
        req: http.IncomingMessage,
        socket: import('node:stream').Duplex,
        head: Buffer,
    ): Promise<void> {
        const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
        if (url.pathname !== '/v1/events' && url.pathname !== '/v1/dictation') {
            socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
        }

        if (isCrossSiteBlocked(req, false)) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
        }

        const { token } = extractWsToken(req);
        const principal = this._auth.authenticateRawToken(token) ?? this._authenticateSessionCookie(req);
        if (principal === null) {
            socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
        }

        if (url.pathname === '/v1/dictation') {
            const authz = this._auth.authorizeDictation(principal);
            if (!authz.allowed) {
                socket.write(`HTTP/1.1 ${authz.status} Forbidden\r\nConnection: close\r\n\r\n`);
                socket.destroy();
                return;
            }
            if (!this._dictation) {
                socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
                socket.destroy();
                return;
            }
            this._dictationWss.handleUpgrade(req, socket, head, (ws) => {
                this._dictation!.attachClient(ws);
            });
            return;
        }

        const afterSeqParam = url.searchParams.get('afterSeq');
        const afterSeq = afterSeqParam === null ? 0 : Number(afterSeqParam);
        if (!Number.isInteger(afterSeq) || afterSeq < 0) {
            socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
        }

        this._wss.handleUpgrade(req, socket, head, (ws) => {
            const sub: WsSubscriber = { ws, principal, queue: [], flushing: false };
            this._subscribers.add(sub);

            ws.on('close', () => {
                this._subscribers.delete(sub);
            });
            ws.on('error', () => {
                this._subscribers.delete(sub);
            });

            // Replay backlog filtered server-side by principal scope before streaming live events
            const backlog = this._meta.getEventsAfter(afterSeq, 1000);
            for (const ev of backlog) {
                if (this._isEventVisibleTo(principal, ev)) {
                    this._enqueueWs(sub, JSON.stringify(ev));
                }
            }
        });
    }

    private async _handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const method = (req.method ?? 'GET').toUpperCase();
        const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
        const pathname = url.pathname;
        const staticAsset =
            this._webDir !== undefined
                ? (STATIC_ASSETS[pathname] ?? resolveDynamicStaticAsset(pathname))
                : undefined;

        // Fetch Metadata CSRF/XS-Leak guard BEFORE authentication
        if (isCrossSiteBlocked(req, Boolean(staticAsset))) {
            sendJson(res, 403, { error: { code: 'CROSS_SITE_FORBIDDEN', message: 'Cross-site requests are forbidden' } });
            return;
        }

        // Static WebGUI assets (no secrets in HTML/JS/CSS; strict CSP + Trusted Types)
        if ((method === 'GET' || method === 'HEAD') && staticAsset !== undefined && this._webDir !== undefined) {
            const assetRoot = 'rootDir' in staticAsset && typeof staticAsset.rootDir === 'string'
                ? staticAsset.rootDir
                : this._webDir;
            const fullPath = path.resolve(assetRoot, staticAsset.file);
            if (!fullPath.startsWith(assetRoot + path.sep)) {
                sendJson(res, 404, { error: { code: 'ASSET_NOT_FOUND', message: 'WebGUI asset not found' } });
                return;
            }
            const cached = this._loadStaticAssetCached(fullPath);
            if (!cached) {
                sendJson(res, 404, { error: { code: 'ASSET_NOT_FOUND', message: 'WebGUI asset not found' } });
                return;
            }
            const cacheControl =
                'cacheControl' in staticAsset && typeof staticAsset.cacheControl === 'string'
                    ? staticAsset.cacheControl
                    : 'no-cache';
            const csp =
                'csp' in staticAsset && typeof staticAsset.csp === 'string'
                    ? staticAsset.csp
                    : WEBGUI_CSP;
            const extraHeaders =
                'extraHeaders' in staticAsset && staticAsset.extraHeaders ? staticAsset.extraHeaders : {};
            const compressible =
                isCompressibleContentType(staticAsset.contentType) && cached.raw.length >= MIN_COMPRESS_STATIC_BYTES;
            const varyHeader = compressible
                ? 'Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Accept-Encoding'
                : 'Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site';

            if (ifNoneMatchMatches(req.headers['if-none-match'], cached.etag)) {
                res.writeHead(304, {
                    ...baseSecurityHeaders(),
                    vary: varyHeader,
                    'permissions-policy': 'camera=(), geolocation=(), microphone=(self), focus-without-user-activation=()',
                    'content-security-policy': csp,
                    'cache-control': cacheControl,
                    etag: cached.etag,
                    ...extraHeaders,
                });
                res.end();
                return;
            }

            let payload = cached.raw;
            let contentEncoding: string | undefined;
            if (compressible) {
                const enc = negotiateEncoding(req);
                if (enc === 'br') {
                    if (!cached.br) {
                        cached.br = brotliCompressSync(cached.raw, {
                            params: {
                                [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
                                [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
                            },
                        });
                    }
                    payload = cached.br;
                    contentEncoding = 'br';
                } else if (enc === 'gzip') {
                    if (!cached.gzip) {
                        cached.gzip = gzipSync(cached.raw, { level: 6 });
                    }
                    payload = cached.gzip;
                    contentEncoding = 'gzip';
                }
            }

            res.writeHead(200, {
                ...baseSecurityHeaders(),
                vary: varyHeader,
                'permissions-policy': 'camera=(), geolocation=(), microphone=(self), focus-without-user-activation=()',
                'content-security-policy': csp,
                'content-type': staticAsset.contentType,
                'cache-control': cacheControl,
                etag: cached.etag,
                ...(contentEncoding ? { 'content-encoding': contentEncoding } : {}),
                'content-length': payload.length,
                ...extraHeaders,
            });
            res.end(method === 'HEAD' ? undefined : payload);
            return;
        }

        // WebGUI session auth routes (/auth/session, /auth/login, /auth/logout)
        if (pathname === '/auth/session' && method === 'GET') {
            const session = this._lookupSessionCookie(req);
            if (!session) {
                sendJson(res, 401, { authenticated: false });
                return;
            }
            sendJson(
                res,
                200,
                {
                    authenticated: true,
                    profile: this._auth.profile,
                    displayName: this._displayName,
                    scope: session.principal.scope,
                },
                session.refreshed ? { 'set-cookie': this._buildSessionCookie(req, session.sid) } : {},
            );
            return;
        }

        if (pathname === '/auth/login' && method === 'POST') {
            const body = await readJsonBody(req, 4096);
            const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
            const principal = this._auth.authenticateRawToken(rawToken);
            if (principal === null || principal.scope !== 'webgui') {
                sendJson(res, 401, {
                    error: { code: 'INVALID_WEBGUI_TOKEN', message: 'A valid webgui token is required' },
                });
                return;
            }
            const sid = this._createWebSession(principal);
            sendJson(
                res,
                200,
                {
                    authenticated: true,
                    profile: this._auth.profile,
                    displayName: this._displayName,
                    scope: principal.scope,
                },
                { 'set-cookie': this._buildSessionCookie(req, sid) },
            );
            return;
        }

        if (pathname === '/auth/logout' && method === 'POST') {
            const cookies = parseCookies(req.headers.cookie);
            for (const name of ['__Host-threema_session', 'threema_session']) {
                const sid = cookies.get(name);
                if (sid) this._meta.deleteWebSession(sid);
            }
            const https = isRequestHttps(req);
            const clearCookies = [
                'threema_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0',
                ...(https ? ['__Host-threema_session=; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=0'] : []),
            ];
            sendJson(
                res,
                200,
                { ok: true },
                {
                    'set-cookie': clearCookies,
                    'clear-site-data': '"cookies", "storage", "cache"',
                },
            );
            return;
        }

        const principal = this._authenticateRequest(req);
        if (principal === null) {
            sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Missing or invalid Bearer token or session' } });
            return;
        }

        // GET /v1/health
        if (method === 'GET' && pathname === '/v1/health') {
            const st = this._runtime.getStatus();
            sendJson(res, 200, {
                profile: this._auth.profile,
                displayName: this._displayName,
                profileKind: this._auth.profileKind,
                scope: principal.scope,
                state: st.state,
                connected: st.connected,
                ready: st.ready,
                pinsLoaded: st.pinsLoaded,
                pinCount: st.pinCount,
                identity: st.identity,
                d2mDeviceId: st.d2mDeviceId,
                cspDeviceId: st.cspDeviceId,
                lastEventSeq: this._meta.getLastEventSeq(),
                uptimeMs: Date.now() - this._startedAtMs,
            });
            return;
        }

        // GET /v1/dictation/status (webgui-only secret-free STT readiness & provider catalog)
        if (method === 'GET' && pathname === '/v1/dictation/status') {
            const authz = this._auth.authorizeDictation(principal);
            if (!authz.allowed) {
                sendJson(res, authz.status, { error: { code: authz.code, message: authz.reason } });
                return;
            }
            if (!this._dictation) {
                const emptyReg = new SttRegistry();
                sendJson(res, 200, {
                    enabled: false,
                    defaultProvider: null,
                    defaultLanguage: 'auto',
                    defaultCleanup: 'clean',
                    providers: [],
                    catalog: emptyReg.getCatalog(),
                    manageable: false,
                    audio: STT_AUDIO_CONTRACT,
                    activeSessions: 0,
                    maxConcurrentSessions: 0,
                });
                return;
            }
            sendJson(res, 200, {
                ...this._dictation.getStatus(),
                manageable: Boolean(this._dictationConfigStore),
            });
            return;
        }

        // PUT / DELETE /v1/dictation/providers/:id (webgui-only write-only STT provider setup & hot-reload)
        const sttProviderMatch = /^\/v1\/dictation\/providers\/([a-z0-9._-]{1,64})$/.exec(pathname);
        if (sttProviderMatch && (method === 'PUT' || method === 'DELETE')) {
            const authz = this._auth.authorizeDictation(principal);
            if (!authz.allowed) {
                sendJson(res, authz.status, { error: { code: authz.code, message: authz.reason } });
                return;
            }
            if (!this._dictation || !this._dictationConfigStore) {
                sendJson(res, 501, {
                    error: {
                        code: 'STT_CONFIG_UNSUPPORTED',
                        message: 'In-App STT-Konfiguration auf diesem Server nicht aktiv',
                    },
                });
                return;
            }
            const providerId = sttProviderMatch[1]!;
            try {
                if (method === 'PUT') {
                    const body = await readJsonBody(req, 8192);
                    this._dictationConfigStore.configureProvider(providerId, {
                        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
                        baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
                        model: typeof body.model === 'string' ? body.model : undefined,
                        label: typeof body.label === 'string' ? body.label : undefined,
                    });
                } else {
                    this._dictationConfigStore.removeProvider(providerId);
                }
                const nextStatus = {
                    ...this._dictation.getStatus(),
                    manageable: true,
                };
                const event = this._meta.appendEvent({
                    type: 'dictation.status.updated',
                    chatId: null,
                    payload: {
                        enabled: nextStatus.enabled,
                        defaultProvider: nextStatus.defaultProvider,
                        providerCount: nextStatus.providers.length,
                        updatedAtMs: Date.now(),
                    },
                });
                if (event) {
                    this._broadcastEvent(event);
                }
                sendJson(res, 200, nextStatus);
            } catch (err) {
                if (err instanceof SttConfigError) {
                    sendJson(res, err.status, { error: { code: err.code, message: err.message } });
                    return;
                }
                this._log.error('[stt-config] Failed to update provider:', err);
                sendJson(res, 500, {
                    error: { code: 'STT_CONFIG_FAILED', message: 'STT-Anbieter konnte nicht gespeichert werden' },
                });
            }
            return;
        }

        // GET /v1/ui-prefs and PATCH /v1/ui-prefs (webgui-only cross-device user preference sync)
        if (pathname === '/v1/ui-prefs' && (method === 'GET' || method === 'PATCH')) {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'UI preferences require webgui scope' } });
                return;
            }
            if (method === 'GET') {
                sendJson(res, 200, this._meta.getUiPrefs());
                return;
            }
            const body = await readJsonBody(req, 4096);
            let theme: string | undefined;
            let font: string | undefined;
            let colorScheme: UiColorScheme | undefined;
            let dictationProvider: string | undefined;
            let dictationLanguage: UiDictationLanguage | undefined;
            let dictationCleanup: UiDictationCleanup | undefined;
            let linkPreviewEnabled: boolean | undefined;
            let cleanLinksOnPaste: boolean | undefined;
            let wordPredictEnabled: boolean | undefined;
            let wordPredictSensitivity: UiWordPredictSensitivity | undefined;
            let wordPredictReplyBackend: UiWordPredictReplyBackend | undefined;

            if (body.theme !== undefined) {
                if (typeof body.theme !== 'string' || !this._validThemes.has(body.theme)) {
                    sendJson(res, 400, { error: { code: 'INVALID_UI_PREFS', message: 'Unknown theme id' } });
                    return;
                }
                theme = body.theme;
            }
            if (body.font !== undefined) {
                if (typeof body.font !== 'string' || !this._validFonts.has(body.font)) {
                    sendJson(res, 400, { error: { code: 'INVALID_UI_PREFS', message: 'Unknown font id' } });
                    return;
                }
                font = body.font;
            }
            if (body.colorScheme !== undefined) {
                if (body.colorScheme !== 'system' && body.colorScheme !== 'light' && body.colorScheme !== 'dark') {
                    sendJson(res, 400, {
                        error: { code: 'INVALID_UI_PREFS', message: 'colorScheme must be system, light, or dark' },
                    });
                    return;
                }
                colorScheme = body.colorScheme;
            }
            if (body.dictationProvider !== undefined) {
                if (typeof body.dictationProvider !== 'string' || !/^[a-z0-9._-]{1,64}$/.test(body.dictationProvider)) {
                    sendJson(res, 400, { error: { code: 'INVALID_UI_PREFS', message: 'Invalid dictationProvider id' } });
                    return;
                }
                dictationProvider = body.dictationProvider;
            }
            if (body.dictationLanguage !== undefined) {
                if (body.dictationLanguage !== 'auto' && body.dictationLanguage !== 'de' && body.dictationLanguage !== 'en') {
                    sendJson(res, 400, {
                        error: { code: 'INVALID_UI_PREFS', message: 'dictationLanguage must be auto, de, or en' },
                    });
                    return;
                }
                dictationLanguage = body.dictationLanguage;
            }
            if (body.dictationCleanup !== undefined) {
                if (body.dictationCleanup !== 'clean' && body.dictationCleanup !== 'verbatim') {
                    sendJson(res, 400, {
                        error: { code: 'INVALID_UI_PREFS', message: 'dictationCleanup must be clean or verbatim' },
                    });
                    return;
                }
                dictationCleanup = body.dictationCleanup;
            }
            if (body.linkPreviewEnabled !== undefined) {
                if (typeof body.linkPreviewEnabled !== 'boolean') {
                    sendJson(res, 400, {
                        error: { code: 'INVALID_UI_PREFS', message: 'linkPreviewEnabled must be boolean' },
                    });
                    return;
                }
                linkPreviewEnabled = body.linkPreviewEnabled;
            }
            if (body.cleanLinksOnPaste !== undefined) {
                if (typeof body.cleanLinksOnPaste !== 'boolean') {
                    sendJson(res, 400, {
                        error: { code: 'INVALID_UI_PREFS', message: 'cleanLinksOnPaste must be boolean' },
                    });
                    return;
                }
                cleanLinksOnPaste = body.cleanLinksOnPaste;
            }
            if (body.wordPredictEnabled !== undefined) {
                if (typeof body.wordPredictEnabled !== 'boolean') {
                    sendJson(res, 400, {
                        error: { code: 'INVALID_UI_PREFS', message: 'wordPredictEnabled must be boolean' },
                    });
                    return;
                }
                wordPredictEnabled = body.wordPredictEnabled;
            }
            if (body.wordPredictSensitivity !== undefined) {
                if (
                    body.wordPredictSensitivity !== 'conservative' &&
                    body.wordPredictSensitivity !== 'balanced' &&
                    body.wordPredictSensitivity !== 'active'
                ) {
                    sendJson(res, 400, {
                        error: {
                            code: 'INVALID_UI_PREFS',
                            message: 'wordPredictSensitivity must be conservative, balanced, or active',
                        },
                    });
                    return;
                }
                wordPredictSensitivity = body.wordPredictSensitivity;
            }
            if (body.wordPredictReplyBackend !== undefined) {
                if (
                    body.wordPredictReplyBackend !== 'auto' &&
                    body.wordPredictReplyBackend !== 'local' &&
                    body.wordPredictReplyBackend !== 'agy' &&
                    body.wordPredictReplyBackend !== 'off'
                ) {
                    sendJson(res, 400, {
                        error: {
                            code: 'INVALID_UI_PREFS',
                            message: 'wordPredictReplyBackend must be auto, local, agy, or off',
                        },
                    });
                    return;
                }
                wordPredictReplyBackend = body.wordPredictReplyBackend;
            }

            const { prefs, event } = this._meta.updateUiPrefs({
                theme,
                font,
                colorScheme,
                dictationProvider,
                dictationLanguage,
                dictationCleanup,
                linkPreviewEnabled,
                cleanLinksOnPaste,
                wordPredictEnabled,
                wordPredictSensitivity,
                wordPredictReplyBackend,
            });
            this._broadcastEvent(event);
            sendJson(res, 200, prefs);
            return;
        }

        // GET /v1/predict/status & POST /v1/predict (webgui-only prediction endpoints)
        if (method === 'GET' && pathname === '/v1/predict/status') {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Local prediction requires webgui scope' } });
                return;
            }
            if (this._predictDisabled) {
                sendJson(res, 200, {
                    available: false,
                    model: null,
                    circuit: 'closed',
                    disabled: true,
                    wordBase: { available: false, model: null, circuit: 'closed' },
                    fastApi: { available: false, model: null, circuit: 'closed' },
                });
                return;
            }
            const localStatus = await this._localPredict.getStatus();
            const wordBaseStatus = await this._baseWordPredict.getStatus();
            const fastApiStatus = this._fastPredict.getStatus();
            sendJson(res, 200, {
                ...localStatus,
                wordBase: wordBaseStatus,
                fastApi: fastApiStatus,
            });
            return;
        }

        // POST /v1/predict/word (webgui-only loopback single-word Base-LLM completion with P(word)/Z confidence)
        if (method === 'POST' && pathname === '/v1/predict/word') {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Word prediction requires webgui scope' } });
                return;
            }
            if (this._predictDisabled) {
                sendJson(res, 200, { suffix: null, disabled: true });
                return;
            }
            const body = await readJsonBody(req, 8 * 1024);
            const chatId = typeof body.chatId === 'string' ? body.chatId : '';
            const before = typeof body.before === 'string' ? body.before : '';
            const prefix = typeof body.prefix === 'string' ? body.prefix : '';
            if (!isValidChatId(chatId)) {
                sendJson(res, 400, { error: { code: 'INVALID_CHAT_ID', message: 'Valid chatId is required' } });
                return;
            }
            if (before.length > 600 || prefix.length > 64) {
                sendJson(res, 200, { suffix: null });
                return;
            }
            const conv = this._runtime.getConversation(chatId);
            if (!conv) {
                sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                return;
            }
            const page = await this._messageCache.getPage(chatId, { limit: 8 });
            if (res.destroyed || res.writableEnded) return;
            const abort = new AbortController();
            res.once('close', () => {
                if (!res.writableEnded) abort.abort();
            });
            const wordRes = await this._baseWordPredict.completeWord({
                messages: page.messages,
                before,
                prefix,
                signal: abort.signal,
            });
            if (res.writableEnded) return;
            sendJson(
                res,
                200,
                wordRes
                    ? {
                          suffix: wordRes.suffix,
                          confidence: wordRes.confidence,
                          model: wordRes.model,
                          latencyMs: wordRes.latencyMs,
                      }
                    : { suffix: null },
            );
            return;
        }

        if (method === 'POST' && pathname === '/v1/predict') {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Local prediction requires webgui scope' } });
                return;
            }
            if (this._predictDisabled) {
                sendJson(res, 200, { suffix: null, disabled: true });
                return;
            }
            const body = await readJsonBody(req, 8 * 1024);
            const chatId = typeof body.chatId === 'string' ? body.chatId : '';
            const draft = typeof body.draft === 'string' ? body.draft : '';
            if (!isValidChatId(chatId)) {
                sendJson(res, 400, { error: { code: 'INVALID_CHAT_ID', message: 'Valid chatId is required' } });
                return;
            }
            if (draft.length > 600) {
                sendJson(res, 200, { suffix: null });
                return;
            }
            const conv = this._runtime.getConversation(chatId);
            if (!conv) {
                sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                return;
            }
            const page = await this._messageCache.getPage(chatId, { limit: 12 });
            if (res.destroyed || res.writableEnded) return;
            const abort = new AbortController();
            res.once('close', () => {
                if (!res.writableEnded) abort.abort();
            });

            if (draft.length === 0 && this._fastPredict.getStatus().available) {
                const fastRes = await this._fastPredict.predictReplies({
                    chatId,
                    messages: page.messages,
                    signal: abort.signal,
                });
                if (res.writableEnded || abort.signal.aborted) return;
                if (fastRes && fastRes.choices.length > 0) {
                    sendJson(res, 200, {
                        suffix: fastRes.choices[0],
                        choices: fastRes.choices,
                        mode: 'reply',
                        source: 'fast-api',
                        model: fastRes.model,
                        cached: fastRes.cached,
                        latencyMs: fastRes.latencyMs,
                    });
                    return;
                }
                // If the configured fast API is still healthy and intentionally returned [SKIP]
                // or no reply (e.g. user spoke last), do not fall back to a stopped local LLM.
                if (this._fastPredict.getStatus().available) {
                    sendJson(res, 200, { suffix: null, source: 'fast-api' });
                    return;
                }
            }


            if (draft.length > 0 && this._fastPredict.getStatus().available) {
                const fastCont = await this._fastPredict.predictStream({
                    messages: page.messages,
                    draft,
                    signal: abort.signal,
                });
                if (res.writableEnded || abort.signal.aborted) return;
                if (fastCont && fastCont.suffix) {
                    sendJson(res, 200, {
                        suffix: fastCont.suffix,
                        mode: fastCont.mode,
                        source: 'fast-api',
                        model: fastCont.model,
                        latencyMs: fastCont.latencyMs,
                    });
                    return;
                }
                if (this._fastPredict.getStatus().available) {
                    sendJson(res, 200, { suffix: null, source: 'fast-api' });
                    return;
                }
            }

            const result = await this._localPredict.predict({
                messages: page.messages,
                draft,
                signal: abort.signal,
            });
            if (res.writableEnded) return;
            sendJson(
                res,
                200,
                result
                    ? {
                          suffix: result.suffix,
                          choices: result.mode === 'reply' ? [result.suffix] : undefined,
                          mode: result.mode,
                          source: 'local',
                          model: result.model,
                          latencyMs: result.latencyMs,
                      }
                    : { suffix: null },
            );
            return;
        }

        if (method === 'POST' && pathname === '/v1/predict/stream') {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Local prediction requires webgui scope' } });
                return;
            }
            if (this._predictDisabled) {
                sendJson(res, 200, { suffix: null, disabled: true });
                return;
            }
            const body = await readJsonBody(req, 8 * 1024);
            const chatId = typeof body.chatId === 'string' ? body.chatId : '';
            const draft = typeof body.draft === 'string' ? body.draft : '';
            if (!isValidChatId(chatId)) {
                sendJson(res, 400, { error: { code: 'INVALID_CHAT_ID', message: 'Valid chatId is required' } });
                return;
            }
            if (draft.length > 600) {
                sendJson(res, 200, { suffix: null });
                return;
            }
            const conv = this._runtime.getConversation(chatId);
            if (!conv) {
                sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                return;
            }
            const page = await this._messageCache.getPage(chatId, { limit: 12 });
            if (res.destroyed || res.writableEnded) return;
            const abort = new AbortController();
            res.once('close', () => {
                if (!res.writableEnded) abort.abort();
            });

            res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache, no-transform',
                'x-accel-buffering': 'no',
            });
            res.flushHeaders?.();

            let streamSource: 'fast-api' | 'local' = 'local';
            let result: {
                readonly suffix: string;
                readonly mode: 'reply' | 'continue';
                readonly model: string;
                readonly latencyMs: number;
            } | null = null;

            let usedHealthyFastApi = false;
            if (this._fastPredict.getStatus().available) {
                result = await this._fastPredict.predictStream({
                    messages: page.messages,
                    draft,
                    signal: abort.signal,
                    onPartial: (partial) => {
                        if (res.writableEnded || abort.signal.aborted) return;
                        res.write(
                            `data: ${JSON.stringify({
                                suffix: partial.suffix,
                                partial: true,
                                mode: partial.mode,
                                source: 'fast-api',
                                model: partial.model,
                            })}\n\n`,
                        );
                    },
                });
                if (result) {
                    streamSource = 'fast-api';
                }
                usedHealthyFastApi = this._fastPredict.getStatus().available;
            }

            if (!result && !usedHealthyFastApi && !res.writableEnded && !abort.signal.aborted) {
                result = await this._localPredict.predictStream({
                    messages: page.messages,
                    draft,
                    signal: abort.signal,
                    onPartial: (partial) => {
                        if (res.writableEnded || abort.signal.aborted) return;
                        res.write(
                            `data: ${JSON.stringify({
                                suffix: partial.suffix,
                                partial: true,
                                mode: partial.mode,
                                source: 'local',
                                model: partial.model,
                            })}\n\n`,
                        );
                    },
                });
                streamSource = 'local';
            }
            if (!res.writableEnded) {
                res.write(
                    `data: ${JSON.stringify(
                        result
                            ? {
                                  suffix: result.suffix,
                                  choices: result.mode === 'reply' ? [result.suffix] : undefined,
                                  mode: result.mode,
                                  source: streamSource,
                                  model: result.model,
                                  latencyMs: result.latencyMs,
                                  done: true,
                              }
                            : { suffix: null, done: true },
                    )}\n\n`,
                );
                res.end();
            }
            return;
        }

        // POST /v1/link-preview (webgui-only, SSRF-hardened metadata lookup for pasted links)
        if (method === 'POST' && pathname === '/v1/link-preview') {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Link preview requires webgui scope' } });
                return;
            }
            const body = await readJsonBody(req, 4096);
            const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
            const validated = validatePreviewTargetUrl(rawUrl);
            if (!validated) {
                sendJson(res, 400, {
                    error: { code: 'INVALID_URL', message: 'A valid public http(s) URL is required' },
                });
                return;
            }
            const preview = await this._linkPreview.fetchPreview(validated.href);
            if (!preview) {
                sendJson(res, 200, { found: false });
                return;
            }
            sendJson(res, 200, { found: true, preview });
            return;
        }

        // GET /v1/threema-settings & PATCH /v1/threema-settings (webgui-only account/privacy/devices settings)
        if (pathname === '/v1/threema-settings' && (method === 'GET' || method === 'PATCH')) {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Threema account settings require webgui scope' } });
                return;
            }
            if (method === 'GET') {
                if (!this._runtime.getAccountSettings) {
                    sendJson(res, 501, { error: { code: 'SETTINGS_UNSUPPORTED', message: 'Account settings unsupported' } });
                    return;
                }
                const data = await withTimeout(this._runtime.getAccountSettings(), this._sendTimeoutMs, 'getAccountSettings');
                sendJson(res, 200, data);
                return;
            }
            if (!this._runtime.updateAccountSettings) {
                sendJson(res, 501, { error: { code: 'SETTINGS_UNSUPPORTED', message: 'Account settings update unsupported' } });
                return;
            }
            const body = await readJsonBody(req, 16_384);
            const patch: Record<string, unknown> = {};
            if (body.nickname !== undefined) {
                if (typeof body.nickname !== 'string' || body.nickname.length > 64) {
                    sendJson(res, 400, { error: { code: 'INVALID_SETTINGS', message: 'nickname must be <= 64 chars' } });
                    return;
                }
                patch.nickname = body.nickname;
            }
            if (body.deviceName !== undefined) {
                if (typeof body.deviceName !== 'string' || body.deviceName.trim().length === 0 || body.deviceName.length > 64) {
                    sendJson(res, 400, { error: { code: 'INVALID_SETTINGS', message: 'deviceName must be 1..64 chars' } });
                    return;
                }
                patch.deviceName = body.deviceName;
            }
            if (body.sendReadReceipts !== undefined) {
                if (typeof body.sendReadReceipts !== 'boolean') {
                    sendJson(res, 400, { error: { code: 'INVALID_SETTINGS', message: 'sendReadReceipts must be boolean' } });
                    return;
                }
                patch.sendReadReceipts = body.sendReadReceipts;
            }
            if (body.sendTypingIndicator !== undefined) {
                if (typeof body.sendTypingIndicator !== 'boolean') {
                    sendJson(res, 400, { error: { code: 'INVALID_SETTINGS', message: 'sendTypingIndicator must be boolean' } });
                    return;
                }
                patch.sendTypingIndicator = body.sendTypingIndicator;
            }
            if (body.blockUnknown !== undefined) {
                if (typeof body.blockUnknown !== 'boolean') {
                    sendJson(res, 400, { error: { code: 'INVALID_SETTINGS', message: 'blockUnknown must be boolean' } });
                    return;
                }
                patch.blockUnknown = body.blockUnknown;
            }
            if (body.blockedIdentities !== undefined) {
                if (!Array.isArray(body.blockedIdentities) || body.blockedIdentities.length > 500) {
                    sendJson(res, 400, { error: { code: 'INVALID_SETTINGS', message: 'blockedIdentities must be array <= 500' } });
                    return;
                }
                const validIds = body.blockedIdentities.filter(
                    (id): id is string => typeof id === 'string' && /^[A-Z0-9*][A-Z0-9]{7}$/i.test(id.trim()),
                );
                patch.blockedIdentities = validIds.map((id) => id.trim().toUpperCase());
            }
            const updated = await withTimeout(
                this._runtime.updateAccountSettings(patch),
                this._sendTimeoutMs,
                'updateAccountSettings',
            );
            sendJson(res, 200, updated);
            return;
        }

        // POST /v1/contacts/lookup (webgui-only)
        if (method === 'POST' && pathname === '/v1/contacts/lookup') {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Contact lookup requires webgui scope' } });
                return;
            }
            if (!this._runtime.lookupContact) {
                sendJson(res, 501, { error: { code: 'CONTACTS_UNSUPPORTED', message: 'Contact lookup unsupported' } });
                return;
            }
            const body = await readJsonBody(req, 4096);
            const identity = typeof body.identity === 'string' ? body.identity.trim().toUpperCase() : '';
            if (!/^[A-Z0-9*][A-Z0-9]{7}$/.test(identity)) {
                sendJson(res, 400, { error: { code: 'INVALID_IDENTITY', message: '8-character Threema ID required' } });
                return;
            }
            const result = await withTimeout(this._runtime.lookupContact(identity), this._sendTimeoutMs, 'lookupContact');
            sendJson(res, 200, result);
            return;
        }

        // POST /v1/contacts (webgui-only create contact)
        if (method === 'POST' && pathname === '/v1/contacts') {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Creating contacts requires webgui scope' } });
                return;
            }
            if (!this._runtime.createContact) {
                sendJson(res, 501, { error: { code: 'CONTACTS_UNSUPPORTED', message: 'Contact creation unsupported' } });
                return;
            }
            const body = await readJsonBody(req, 4096);
            const identity = typeof body.identity === 'string' ? body.identity.trim().toUpperCase() : '';
            if (!/^[A-Z0-9*][A-Z0-9]{7}$/.test(identity)) {
                sendJson(res, 400, { error: { code: 'INVALID_IDENTITY', message: '8-character Threema ID required' } });
                return;
            }
            const firstName = typeof body.firstName === 'string' ? body.firstName.trim().slice(0, 80) : undefined;
            const lastName = typeof body.lastName === 'string' ? body.lastName.trim().slice(0, 80) : undefined;
            const result = await withTimeout(
                this._runtime.createContact({ identity, firstName, lastName }),
                this._sendTimeoutMs,
                'createContact',
            );
            if (!result.ok) {
                sendJson(res, 400, { error: { code: 'CONTACT_CREATE_FAILED', message: result.reason || 'Failed' } });
                return;
            }
            sendJson(res, 201, result);
            return;
        }

        // POST /v1/groups (webgui-only create group)
        if (method === 'POST' && pathname === '/v1/groups') {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Creating groups requires webgui scope' } });
                return;
            }
            if (!this._runtime.createGroup) {
                sendJson(res, 501, { error: { code: 'GROUPS_UNSUPPORTED', message: 'Group creation unsupported' } });
                return;
            }
            const body = await readJsonBody(req, 16_384);
            const name = typeof body.name === 'string' ? body.name.trim() : '';
            const rawMembers = Array.isArray(body.memberIdentities) ? body.memberIdentities : [];
            const memberIdentities = Array.from(
                new Set(
                    rawMembers
                        .filter((m): m is string => typeof m === 'string' && /^[A-Z0-9*][A-Z0-9]{7}$/i.test(m.trim()))
                        .map((m) => m.trim().toUpperCase()),
                ),
            );
            if (name.length === 0 || name.length > 100) {
                sendJson(res, 400, { error: { code: 'INVALID_GROUP', message: 'Group name must be 1..100 characters' } });
                return;
            }
            if (memberIdentities.length > 250) {
                sendJson(res, 400, { error: { code: 'INVALID_GROUP', message: 'Too many members' } });
                return;
            }
            const result = await withTimeout(
                this._runtime.createGroup({ name, memberIdentities }),
                Math.max(this._sendTimeoutMs, 20_000),
                'createGroup',
            );
            if (!result.ok) {
                sendJson(res, 400, { error: { code: 'GROUP_CREATE_FAILED', message: result.reason || 'Failed' } });
                return;
            }
            sendJson(res, 201, result);
            return;
        }

        // GET /v1/conversations
        if (method === 'GET' && pathname === '/v1/conversations') {
            const all = await this._runtime.listConversations();
            const visible = all.filter((c) =>
                this._auth.canReadChat(principal, { chatId: c.chatId, isGroup: c.type === 'group' }),
            );
            sendCompressedJson(req, res, 200, { conversations: visible, count: visible.length });
            return;
        }

        // GET /v1/search?q=...&limit=... (webgui-only full-text search across messages & conversations)
        if (method === 'GET' && pathname === '/v1/search') {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Full-text search requires webgui scope' } });
                return;
            }
            const q = (url.searchParams.get('q') ?? '').trim();
            if (q.length < 2 || q.length > 200) {
                sendJson(res, 200, { query: q, conversations: [], messages: [] });
                return;
            }
            const rawLimit = Number(url.searchParams.get('limit') ?? 30);
            const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(80, Math.floor(rawLimit))) : 30;
            const qLower = q.toLowerCase();
            const allConvs = await this._runtime.listConversations();
            const matchingConvs = allConvs.filter(
                (c) =>
                    (c.displayName || '').toLowerCase().includes(qLower) ||
                    (c.identity || '').toLowerCase().includes(qLower),
            );
            const messages = this._runtime.searchMessages
                ? await withTimeout(this._runtime.searchMessages(q, limit), this._sendTimeoutMs, 'searchMessages')
                : [];
            sendCompressedJson(req, res, 200, { query: q, conversations: matchingConvs, messages });
            return;
        }

        // GET /v1/starred-messages (webgui-only list of starred messages, optionally filtered by chatId)
        if (method === 'GET' && pathname === '/v1/starred-messages') {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Starred messages require webgui scope' } });
                return;
            }
            const rawChatId = url.searchParams.get('chatId');
            if (rawChatId !== null && rawChatId.length > 0 && !isValidChatId(rawChatId)) {
                sendJson(res, 400, { error: { code: 'INVALID_CHAT_ID', message: 'Malformed chatId' } });
                return;
            }
            const starred = this._meta.listStarredMessages(rawChatId && rawChatId.length > 0 ? rawChatId : undefined);
            sendCompressedJson(req, res, 200, { starred });
            return;
        }

        // DELETE /v1/conversations/:chatId (webgui-only delete conversation history & hide)
        const deleteConvMatch = /^\/v1\/conversations\/([^/]+)$/.exec(pathname);
        if (method === 'DELETE' && deleteConvMatch) {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Deleting conversations requires webgui scope' } });
                return;
            }
            const chatId = decodeURIComponent(deleteConvMatch[1]!);
            if (!isValidChatId(chatId)) {
                sendJson(res, 400, { error: { code: 'INVALID_CHAT_ID', message: 'Malformed chatId' } });
                return;
            }
            if (!this._runtime.deleteConversation) {
                sendJson(res, 501, { error: { code: 'DELETE_CONV_UNSUPPORTED', message: 'Runtime does not support conversation deletion' } });
                return;
            }
            const result = await withTimeout(this._runtime.deleteConversation(chatId), this._sendTimeoutMs, 'deleteConversation');
            if (!result.ok) {
                sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: result.reason || 'Conversation not found' } });
                return;
            }
            this._messageCache.invalidate(chatId);
            const starClearedEv = this._meta.removeStarredForChat(chatId);
            if (starClearedEv) this._broadcastEvent(starClearedEv);
            sendJson(res, 200, { ok: true, chatId });
            return;
        }

        // POST /v1/approvals  (webgui-only: mints single-use bound approval token for assist send)
        if (method === 'POST' && pathname === '/v1/approvals') {
            const decision = this._auth.authorizeApprovalMint(principal);
            if (!decision.allowed) {
                sendJson(res, decision.status, { error: { code: decision.code, message: decision.reason } });
                return;
            }
            const body = await readJsonBody(req, this._maxBodyBytes);
            const chatId = typeof body.chatId === 'string' ? body.chatId : '';
            const text = typeof body.text === 'string' ? body.text : '';
            const quoteMessageId = typeof body.quoteMessageId === 'string' ? body.quoteMessageId : undefined;
            const ttlMs = typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs) ? body.ttlMs : 5 * 60 * 1000;

            if (!isValidChatId(chatId) || text.length === 0 || text.length > MAX_TEXT_LENGTH) {
                sendJson(res, 400, { error: { code: 'INVALID_REQUEST', message: 'Valid chatId and non-empty text required' } });
                return;
            }
            const payloadHash = computeSendPayloadHash({ chatId, type: 'text', text, quoteMessageId });
            const issued = this._meta.createApproval(chatId, payloadHash, ttlMs);
            sendJson(res, 201, {
                approvalToken: issued.approvalToken,
                chatId,
                payloadHash,
                expiresAtMs: issued.expiresAtMs,
            });
            return;
        }

        // Conversation sub-routes: /v1/conversations/:chatId/...
        const convMatch =
            /^\/v1\/conversations\/([^/]+)\/(details|messages|files|polls|read|avatar|pin|archive|clear|typing|contact|group)(?:\/([^/]+)(?:\/(media|retry|reactions|forward|star|poll-vote|poll-close))?)?$/.exec(
                pathname,
            );
        if (convMatch) {
            const chatId = decodeURIComponent(convMatch[1]!);
            const subAction = convMatch[2]!;
            const mediaMsgId = convMatch[3] ? decodeURIComponent(convMatch[3]) : undefined;
            const msgSubAction = convMatch[4];

            if (!isValidChatId(chatId)) {
                sendJson(res, 400, { error: { code: 'INVALID_CHAT_ID', message: 'Malformed chatId' } });
                return;
            }

            const conv = await this._runtime.getConversation(chatId);
            const isGroup = conv ? conv.type === 'group' : chatId.startsWith('group:');

            // GET /v1/conversations/:chatId/details
            if (method === 'GET' && subAction === 'details' && mediaMsgId === undefined) {
                const authz = this._auth.authorizeChatAction(principal, 'read', { chatId, isGroup });
                if (!authz.allowed) {
                    sendJson(res, authz.status, { error: { code: authz.code, message: authz.reason } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                const details = this._runtime.getConversationDetails
                    ? await this._runtime.getConversationDetails(chatId)
                    : null;
                if (details) {
                    sendCompressedJson(req, res, 200, { details });
                    return;
                }
                const fallback =
                    conv.type === 'group'
                        ? {
                              chatId: conv.chatId,
                              type: 'group' as const,
                              displayName: conv.displayName,
                              ...(conv.initials ? { initials: conv.initials } : {}),
                              ...(conv.color ? { color: conv.color } : {}),
                              hasAvatar: Boolean(conv.hasAvatar),
                              ...(conv.isLeft !== undefined ? { isLeft: conv.isLeft } : {}),
                              ...(conv.isDisabled !== undefined ? { isDisabled: conv.isDisabled } : {}),
                              members: [],
                              memberCount: conv.memberCount ?? 0,
                              pinned: conv.pinned,
                              archived: conv.archived,
                              totalMessageCount: conv.totalMessageCount,
                              unreadCount: conv.unreadCount,
                              ...(conv.lastActivityAt ? { lastActivityAt: conv.lastActivityAt } : {}),
                          }
                        : {
                              chatId: conv.chatId,
                              type: 'contact' as const,
                              displayName: conv.displayName,
                              ...(conv.identity ? { identity: conv.identity } : {}),
                              ...(conv.initials ? { initials: conv.initials } : {}),
                              ...(conv.color ? { color: conv.color } : {}),
                              hasAvatar: Boolean(conv.hasAvatar),
                              ...(conv.verificationLevel !== undefined ? { verificationLevel: conv.verificationLevel } : {}),
                              ...(conv.isDisabled !== undefined ? { isDisabled: conv.isDisabled } : {}),
                              pinned: conv.pinned,
                              archived: conv.archived,
                              totalMessageCount: conv.totalMessageCount,
                              unreadCount: conv.unreadCount,
                              ...(conv.lastActivityAt ? { lastActivityAt: conv.lastActivityAt } : {}),
                          };
                sendCompressedJson(req, res, 200, { details: fallback });
                return;
            }

            // GET /v1/dictation/status (webgui-only secret-free STT readiness & provider catalog)
        if (method === 'GET' && pathname === '/v1/dictation/status') {
            const authz = this._auth.authorizeDictation(principal);
            if (!authz.allowed) {
                sendJson(res, authz.status, { error: { code: authz.code, message: authz.reason } });
                return;
            }
            if (!this._dictation) {
                sendJson(res, 200, {
                    enabled: false,
                    defaultProvider: null,
                    defaultLanguage: 'auto',
                    defaultCleanup: 'clean',
                    providers: [],
                    audio: STT_AUDIO_CONTRACT,
                    activeSessions: 0,
                    maxConcurrentSessions: 0,
                });
                return;
            }
            sendJson(res, 200, this._dictation.getStatus());
            return;
        }

        // GET /v1/ui-prefs and PATCH /v1/ui-prefs (webgui-only cross-device Theme/Mode/Font sync)
        if (pathname === '/v1/ui-prefs' && (method === 'GET' || method === 'PATCH')) {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'UI preferences require webgui scope' } });
                return;
            }
            if (method === 'GET') {
                sendJson(res, 200, this._meta.getUiPrefs());
                return;
            }
            const body = await readJsonBody(req, 4096);
            let theme: string | undefined;
            let font: string | undefined;
            let colorScheme: UiColorScheme | undefined;

            if (body.theme !== undefined) {
                if (typeof body.theme !== 'string' || !this._validThemes.has(body.theme)) {
                    sendJson(res, 400, { error: { code: 'INVALID_UI_PREFS', message: 'Unknown theme id' } });
                    return;
                }
                theme = body.theme;
            }
            if (body.font !== undefined) {
                if (typeof body.font !== 'string' || !this._validFonts.has(body.font)) {
                    sendJson(res, 400, { error: { code: 'INVALID_UI_PREFS', message: 'Unknown font id' } });
                    return;
                }
                font = body.font;
            }
            if (body.colorScheme !== undefined) {
                if (body.colorScheme !== 'system' && body.colorScheme !== 'light' && body.colorScheme !== 'dark') {
                    sendJson(res, 400, {
                        error: { code: 'INVALID_UI_PREFS', message: 'colorScheme must be system, light, or dark' },
                    });
                    return;
                }
                colorScheme = body.colorScheme;
            }

            const { prefs, event } = this._meta.updateUiPrefs({ theme, font, colorScheme });
            this._broadcastEvent(event);
            sendJson(res, 200, prefs);
            return;
        }

        // GET /v1/conversations/:chatId/avatar
            if (method === 'GET' && subAction === 'avatar' && mediaMsgId === undefined) {
                const authz = this._auth.authorizeChatAction(principal, 'media', { chatId, isGroup });
                if (!authz.allowed) {
                    sendJson(res, authz.status, { error: { code: authz.code, message: authz.reason } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                const avatar = this._runtime.getAvatar ? await this._runtime.getAvatar(chatId) : null;
                if (!avatar || avatar.bytes.length === 0) {
                    sendJson(res, 404, { error: { code: 'AVATAR_NOT_FOUND', message: 'No profile picture for conversation' } });
                    return;
                }
                const buf = Buffer.from(avatar.bytes);
                const etag = computeWeakFreeEtag(buf);
                if (ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
                    res.writeHead(304, {
                        ...baseSecurityHeaders(),
                        etag,
                        'cache-control': 'private, max-age=300',
                    });
                    res.end();
                    return;
                }
                res.writeHead(200, {
                    ...baseSecurityHeaders(),
                    'content-type': avatar.mediaType || 'image/jpeg',
                    'content-length': buf.length,
                    etag,
                    'cache-control': 'private, max-age=300',
                });
                res.end(buf);
                return;
            }

            // GET /v1/dictation/status (webgui-only secret-free STT readiness & provider catalog)
        if (method === 'GET' && pathname === '/v1/dictation/status') {
            const authz = this._auth.authorizeDictation(principal);
            if (!authz.allowed) {
                sendJson(res, authz.status, { error: { code: authz.code, message: authz.reason } });
                return;
            }
            if (!this._dictation) {
                sendJson(res, 200, {
                    enabled: false,
                    defaultProvider: null,
                    defaultLanguage: 'auto',
                    defaultCleanup: 'clean',
                    providers: [],
                    audio: STT_AUDIO_CONTRACT,
                    activeSessions: 0,
                    maxConcurrentSessions: 0,
                });
                return;
            }
            sendJson(res, 200, this._dictation.getStatus());
            return;
        }

        // GET /v1/ui-prefs and PATCH /v1/ui-prefs (webgui-only cross-device Theme/Mode/Font sync)
        if (pathname === '/v1/ui-prefs' && (method === 'GET' || method === 'PATCH')) {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'UI preferences require webgui scope' } });
                return;
            }
            if (method === 'GET') {
                sendJson(res, 200, this._meta.getUiPrefs());
                return;
            }
            const body = await readJsonBody(req, 4096);
            let theme: string | undefined;
            let font: string | undefined;
            let colorScheme: UiColorScheme | undefined;

            if (body.theme !== undefined) {
                if (typeof body.theme !== 'string' || !this._validThemes.has(body.theme)) {
                    sendJson(res, 400, { error: { code: 'INVALID_UI_PREFS', message: 'Unknown theme id' } });
                    return;
                }
                theme = body.theme;
            }
            if (body.font !== undefined) {
                if (typeof body.font !== 'string' || !this._validFonts.has(body.font)) {
                    sendJson(res, 400, { error: { code: 'INVALID_UI_PREFS', message: 'Unknown font id' } });
                    return;
                }
                font = body.font;
            }
            if (body.colorScheme !== undefined) {
                if (body.colorScheme !== 'system' && body.colorScheme !== 'light' && body.colorScheme !== 'dark') {
                    sendJson(res, 400, {
                        error: { code: 'INVALID_UI_PREFS', message: 'colorScheme must be system, light, or dark' },
                    });
                    return;
                }
                colorScheme = body.colorScheme;
            }

            const { prefs, event } = this._meta.updateUiPrefs({ theme, font, colorScheme });
            this._broadcastEvent(event);
            sendJson(res, 200, prefs);
            return;
        }

        // GET / HEAD /v1/conversations/:chatId/messages/:messageId/media (with RFC 9110 Range support for <audio>/<video> seeking)
            if ((method === 'GET' || method === 'HEAD') && subAction === 'messages' && mediaMsgId !== undefined && msgSubAction === 'media') {
                if (!isValidMessageId(mediaMsgId)) {
                    sendJson(res, 400, { error: { code: 'INVALID_MESSAGE_ID', message: 'Malformed messageId' } });
                    return;
                }
                const authz = this._auth.authorizeChatAction(principal, 'media', { chatId, isGroup });
                if (!authz.allowed) {
                    sendJson(res, authz.status, { error: { code: authz.code, message: authz.reason } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                const cacheKey = `${chatId}\x1f${mediaMsgId}`;
                const nowMs = Date.now();
                let cachedEntry = this._mediaStreamCache.get(cacheKey);
                if (cachedEntry && cachedEntry.expiresAt <= nowMs) {
                    this._mediaStreamCacheBytes = Math.max(0, this._mediaStreamCacheBytes - cachedEntry.buf.length);
                    this._mediaStreamCache.delete(cacheKey);
                    cachedEntry = undefined;
                }
                if (!cachedEntry) {
                    const media = await this._runtime.getMedia(chatId, mediaMsgId);
                    if (!media) {
                        sendJson(res, 404, { error: { code: 'MEDIA_NOT_FOUND', message: 'Media not found' } });
                        return;
                    }
                    const freshBuf = Buffer.from(media.bytes);
                    cachedEntry = {
                        buf: freshBuf,
                        mediaType: media.mediaType || 'application/octet-stream',
                        fileName: media.fileName,
                        expiresAt: nowMs + 60_000,
                    };
                    // Cache active media streams up to 48 MiB total so rapid Range probes (<audio>/<video> seeking)
                    // serve from RAM in <0.2ms without re-decrypting from BearSSL storage on every chunk.
                    const maxCacheBytes = 48 * 1024 * 1024;
                    if (freshBuf.length <= 26 * 1024 * 1024) {
                        for (const [k, v] of this._mediaStreamCache) {
                            if (v.expiresAt <= nowMs || this._mediaStreamCacheBytes + freshBuf.length > maxCacheBytes) {
                                this._mediaStreamCacheBytes = Math.max(0, this._mediaStreamCacheBytes - v.buf.length);
                                this._mediaStreamCache.delete(k);
                            }
                        }
                        if (this._mediaStreamCacheBytes + freshBuf.length <= maxCacheBytes) {
                            this._mediaStreamCache.set(cacheKey, cachedEntry);
                            this._mediaStreamCacheBytes += freshBuf.length;
                        }
                    }
                } else {
                    cachedEntry.expiresAt = nowMs + 60_000;
                }
                const buf = cachedEntry.buf;
                const forceDownload = url.searchParams.get('download') === '1';
                const contentType = inferPlayableMediaContentType(cachedEntry.mediaType, cachedEntry.fileName);
                const contentDisposition = buildContentDisposition(
                    forceDownload ? 'attachment' : 'inline',
                    cachedEntry.fileName,
                );
                const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
                if (!forceDownload && rangeHeader) {
                    const parsedRange = parseSingleByteRange(rangeHeader, buf.length);
                    if (parsedRange.kind === 'unsatisfiable') {
                        res.writeHead(416, {
                            ...baseSecurityHeaders(),
                            'content-range': `bytes */${buf.length}`,
                            'accept-ranges': 'bytes',
                            'content-length': 0,
                            'cache-control': 'private, no-store',
                            'x-content-type-options': 'nosniff',
                        });
                        res.end();
                        return;
                    }
                    if (parsedRange.kind === 'ok') {
                        const slice = buf.subarray(parsedRange.start, parsedRange.end + 1);
                        res.writeHead(206, {
                            ...baseSecurityHeaders(),
                            'content-type': contentType,
                            'content-length': slice.length,
                            'content-range': `bytes ${parsedRange.start}-${parsedRange.end}/${buf.length}`,
                            'accept-ranges': 'bytes',
                            'cache-control': 'private, no-store',
                            'x-content-type-options': 'nosniff',
                            ...(contentDisposition ? { 'content-disposition': contentDisposition } : {}),
                        });
                        res.end(method === 'HEAD' ? undefined : slice);
                        return;
                    }
                }
                res.writeHead(200, {
                    ...baseSecurityHeaders(),
                    'content-type': contentType,
                    'content-length': buf.length,
                    'accept-ranges': 'bytes',
                    'cache-control': 'private, no-store',
                    'x-content-type-options': 'nosniff',
                    ...(contentDisposition ? { 'content-disposition': contentDisposition } : {}),
                });
                res.end(method === 'HEAD' ? undefined : buf);
                return;
            }

            // POST /v1/conversations/:chatId/messages/:messageId/retry (webgui-only resend of pending outbound message)
            if (method === 'POST' && subAction === 'messages' && mediaMsgId !== undefined && msgSubAction === 'retry') {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Message retry requires webgui scope' } });
                    return;
                }
                if (!isValidMessageId(mediaMsgId) || !/^\d{1,24}$/.test(mediaMsgId)) {
                    sendJson(res, 400, { error: { code: 'INVALID_MESSAGE_ID', message: 'Malformed numeric messageId' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.retryPendingMessage) {
                    sendJson(res, 501, { error: { code: 'RETRY_UNSUPPORTED', message: 'Runtime does not support message retry' } });
                    return;
                }
                try {
                    const retryTimeoutMs = Math.max(this._sendTimeoutMs, 30_000);
                    const result = await withTimeout(
                        this._runtime.retryPendingMessage(chatId, mediaMsgId),
                        retryTimeoutMs,
                        'retryPendingMessage',
                    );
                    if (!result.ok) {
                        const status = result.reason === 'not_found' ? 404 : result.reason === 'in_flight' ? 409 : 400;
                        sendJson(res, status, {
                            error: { code: 'RETRY_REJECTED', message: result.reason || 'Message cannot be retried' },
                        });
                        return;
                    }
                    sendJson(res, 200, {
                        ok: true,
                        chatId,
                        messageId: mediaMsgId,
                        alreadySent: Boolean(result.alreadySent),
                    });
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    sendJson(res, 502, {
                        error: { code: 'RETRY_FAILED', message: `Retry failed: ${msg}` },
                    });
                }
                return;
            }

            // POST /v1/conversations/:chatId/messages/:messageId/reactions (webgui-only emoji reaction toggle/add/remove)
            if (method === 'POST' && subAction === 'messages' && mediaMsgId !== undefined && msgSubAction === 'reactions') {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Message reactions require webgui scope' } });
                    return;
                }
                if (!isValidMessageId(mediaMsgId)) {
                    sendJson(res, 400, { error: { code: 'INVALID_MESSAGE_ID', message: 'Malformed messageId' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.toggleReaction) {
                    sendJson(res, 501, { error: { code: 'REACTIONS_UNSUPPORTED', message: 'Runtime does not support reactions' } });
                    return;
                }
                const body = await readJsonBody(req, 4096);
                const emoji = typeof body.emoji === 'string' ? body.emoji.trim() : '';
                const actionRaw = body.action === undefined ? 'toggle' : body.action;
                if (emoji.length === 0 || emoji.length > 32 || /[\r\n\t\x00-\x1f]/.test(emoji)) {
                    sendJson(res, 400, { error: { code: 'INVALID_EMOJI', message: 'Non-empty single emoji string required' } });
                    return;
                }
                if (actionRaw !== 'toggle' && actionRaw !== 'add' && actionRaw !== 'remove') {
                    sendJson(res, 400, { error: { code: 'INVALID_ACTION', message: 'action must be toggle, add, or remove' } });
                    return;
                }
                try {
                    const result = await withTimeout(
                        this._runtime.toggleReaction(chatId, mediaMsgId, emoji, actionRaw),
                        this._sendTimeoutMs,
                        'toggleReaction',
                    );
                    if (!result.ok) {
                        const status = result.reason === 'message_not_found' || result.reason === 'conversation_not_found' ? 404 : 400;
                        sendJson(res, status, { error: { code: 'REACTION_REJECTED', message: result.reason || 'Reaction rejected' } });
                        return;
                    }
                    this._messageCache.invalidate(chatId);
                    sendJson(res, 200, {
                        ok: true,
                        chatId,
                        messageId: mediaMsgId,
                        emoji: result.emoji,
                        applied: result.applied,
                    });
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    sendJson(res, 502, { error: { code: 'REACTION_FAILED', message: `Reaction failed: ${msg}` } });
                }
                return;
            }

            // PATCH /v1/conversations/:chatId/messages/:messageId (webgui-only edit own outbound message)
            if (method === 'PATCH' && subAction === 'messages' && mediaMsgId !== undefined && msgSubAction === undefined) {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Message editing requires webgui scope' } });
                    return;
                }
                if (!isValidMessageId(mediaMsgId)) {
                    sendJson(res, 400, { error: { code: 'INVALID_MESSAGE_ID', message: 'Malformed messageId' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.editMessage) {
                    sendJson(res, 501, { error: { code: 'EDIT_UNSUPPORTED', message: 'Runtime does not support message editing' } });
                    return;
                }
                const body = await readJsonBody(req, this._maxBodyBytes);
                const text = typeof body.text === 'string' ? body.text : '';
                if (text.trim().length === 0 || text.length > MAX_TEXT_LENGTH) {
                    sendJson(res, 400, { error: { code: 'INVALID_TEXT', message: `text must be 1..${MAX_TEXT_LENGTH} characters` } });
                    return;
                }
                try {
                    const result = await withTimeout(
                        this._runtime.editMessage(chatId, mediaMsgId, text),
                        this._sendTimeoutMs,
                        'editMessage',
                    );
                    if (!result.ok) {
                        const status =
                            result.reason === 'message_not_found' || result.reason === 'conversation_not_found'
                                ? 404
                                : result.reason === 'not_outbound'
                                  ? 403
                                  : 400;
                        sendJson(res, status, { error: { code: 'EDIT_REJECTED', message: result.reason || 'Edit rejected' } });
                        return;
                    }
                    this._messageCache.invalidate(chatId);
                    sendJson(res, 200, { ok: true, chatId, messageId: mediaMsgId });
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    sendJson(res, 502, { error: { code: 'EDIT_FAILED', message: `Edit failed: ${msg}` } });
                }
                return;
            }

            // DELETE /v1/conversations/:chatId/messages/:messageId?scope=everyone|local (webgui-only)
            if (method === 'DELETE' && subAction === 'messages' && mediaMsgId !== undefined && msgSubAction === undefined) {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Message deletion requires webgui scope' } });
                    return;
                }
                if (!isValidMessageId(mediaMsgId)) {
                    sendJson(res, 400, { error: { code: 'INVALID_MESSAGE_ID', message: 'Malformed messageId' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.deleteMessage) {
                    sendJson(res, 501, { error: { code: 'DELETE_UNSUPPORTED', message: 'Runtime does not support message deletion' } });
                    return;
                }
                const scopeParam = url.searchParams.get('scope') ?? 'local';
                if (scopeParam !== 'everyone' && scopeParam !== 'local') {
                    sendJson(res, 400, { error: { code: 'INVALID_SCOPE', message: 'scope must be everyone or local' } });
                    return;
                }
                try {
                    const result = await withTimeout(
                        this._runtime.deleteMessage(chatId, mediaMsgId, scopeParam),
                        this._sendTimeoutMs,
                        'deleteMessage',
                    );
                    if (!result.ok) {
                        const status =
                            result.reason === 'message_not_found' || result.reason === 'conversation_not_found'
                                ? 404
                                : result.reason === 'not_outbound'
                                  ? 403
                                  : 400;
                        sendJson(res, status, { error: { code: 'DELETE_REJECTED', message: result.reason || 'Delete rejected' } });
                        return;
                    }
                    if (scopeParam === 'local') {
                        this._messageCache.removeMessage(chatId, mediaMsgId);
                    } else {
                        this._messageCache.invalidate(chatId);
                    }
                    const starRemEv = this._meta.removeStarredMessage(chatId, mediaMsgId);
                    if (starRemEv) this._broadcastEvent(starRemEv);
                    sendJson(res, 200, { ok: true, chatId, messageId: mediaMsgId, scope: scopeParam });
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    sendJson(res, 502, { error: { code: 'DELETE_FAILED', message: `Delete failed: ${msg}` } });
                }
                return;
            }

            // POST /v1/conversations/:chatId/messages/:messageId/forward (webgui-only forward to 1..25 chats)
            if (method === 'POST' && subAction === 'messages' && mediaMsgId !== undefined && msgSubAction === 'forward') {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Message forwarding requires webgui scope' } });
                    return;
                }
                if (!isValidMessageId(mediaMsgId)) {
                    sendJson(res, 400, { error: { code: 'INVALID_MESSAGE_ID', message: 'Malformed messageId' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.forwardMessage) {
                    sendJson(res, 501, { error: { code: 'FORWARD_UNSUPPORTED', message: 'Runtime does not support forwarding' } });
                    return;
                }
                const body = await readJsonBody(req, 16_384);
                const rawTargets = Array.isArray(body.targetChatIds) ? body.targetChatIds : [];
                const targetChatIds = Array.from(
                    new Set(rawTargets.filter((t): t is string => typeof t === 'string' && isValidChatId(t))),
                );
                if (targetChatIds.length === 0 || targetChatIds.length > 25) {
                    sendJson(res, 400, {
                        error: { code: 'INVALID_TARGETS', message: 'targetChatIds must contain 1..25 valid chatIds' },
                    });
                    return;
                }
                try {
                    const result = await withTimeout(
                        this._runtime.forwardMessage(chatId, mediaMsgId, targetChatIds),
                        Math.max(this._sendTimeoutMs, 30_000),
                        'forwardMessage',
                    );
                    if (!result.ok) {
                        const status =
                            result.reason === 'message_not_found' ||
                            result.reason === 'conversation_not_found' ||
                            result.reason === 'no_valid_targets'
                                ? 404
                                : 400;
                        sendJson(res, status, { error: { code: 'FORWARD_REJECTED', message: result.reason || 'Forward rejected' } });
                        return;
                    }
                    for (const tid of result.forwardedTo) {
                        this._messageCache.invalidate(tid);
                    }
                    sendJson(res, 200, { ok: true, chatId, messageId: mediaMsgId, forwardedTo: result.forwardedTo });
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    sendJson(res, 502, { error: { code: 'FORWARD_FAILED', message: `Forward failed: ${msg}` } });
                }
                return;
            }

            // POST /v1/conversations/:chatId/messages/:messageId/star (webgui-only toggle/set starred state)
            if (method === 'POST' && subAction === 'messages' && mediaMsgId !== undefined && msgSubAction === 'star') {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Starring messages requires webgui scope' } });
                    return;
                }
                if (!isValidMessageId(mediaMsgId)) {
                    sendJson(res, 400, { error: { code: 'INVALID_MESSAGE_ID', message: 'Malformed messageId' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                const body = await readJsonBody(req, 8192);
                if (body.starred !== undefined && typeof body.starred !== 'boolean') {
                    sendJson(res, 400, { error: { code: 'INVALID_STARRED', message: 'starred must be boolean when provided' } });
                    return;
                }
                const senderName = typeof body.senderName === 'string' ? body.senderName : undefined;
                const textPreview = typeof body.textPreview === 'string' ? body.textPreview : undefined;
                const messageCreatedAt = typeof body.messageCreatedAt === 'string' ? body.messageCreatedAt : undefined;
                const resStar = this._meta.setMessageStarred({
                    chatId,
                    messageId: mediaMsgId,
                    starred: typeof body.starred === 'boolean' ? body.starred : undefined,
                    senderName,
                    textPreview,
                    messageCreatedAt,
                });
                this._broadcastEvent(resStar.event);
                sendJson(res, 200, {
                    ok: true,
                    chatId,
                    messageId: mediaMsgId,
                    starred: resStar.starred,
                    record: resStar.record,
                });
                return;
            }

            // POST /v1/conversations/:chatId/polls (webgui-only create poll)
            if (method === 'POST' && subAction === 'polls' && mediaMsgId === undefined) {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Creating polls requires webgui scope' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.createPoll) {
                    sendJson(res, 501, { error: { code: 'POLLS_UNSUPPORTED', message: 'Runtime does not support polls' } });
                    return;
                }
                const body = await readJsonBody(req, 32_768);
                const description = typeof body.description === 'string' ? body.description.trim() : '';
                const rawChoices = Array.isArray(body.choices) ? body.choices : [];
                const choices = rawChoices
                    .map((c) => (typeof c === 'string' ? c.trim() : ''))
                    .filter((c) => c.length > 0 && c.length <= 200);
                const answerType = body.answerType === 'multiple' ? 'multiple' : 'single';
                const announceType = body.announceType === 'on-close' ? 'on-close' : 'on-every-vote';

                if (description.length === 0 || description.length > 500) {
                    sendJson(res, 400, { error: { code: 'INVALID_POLL', message: 'Poll question must be 1..500 characters' } });
                    return;
                }
                if (choices.length < 2 || choices.length > 20) {
                    sendJson(res, 400, { error: { code: 'INVALID_POLL', message: 'Poll requires 2..20 non-empty options' } });
                    return;
                }
                try {
                    const created = await withTimeout(
                        this._runtime.createPoll(chatId, { description, choices, answerType, announceType }),
                        Math.max(this._sendTimeoutMs, 20_000),
                        'createPoll',
                    );
                    this._messageCache.invalidate(chatId);
                    sendJson(res, 201, { ok: true, chatId, threemaMessageId: created.threemaMsgId });
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    sendJson(res, 502, { error: { code: 'POLL_CREATE_FAILED', message: `Create poll failed: ${msg}` } });
                }
                return;
            }

            // POST /v1/conversations/:chatId/messages/:messageId/poll-vote (webgui-only vote in poll)
            if (method === 'POST' && subAction === 'messages' && mediaMsgId !== undefined && msgSubAction === 'poll-vote') {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Voting in polls requires webgui scope' } });
                    return;
                }
                if (!isValidMessageId(mediaMsgId)) {
                    sendJson(res, 400, { error: { code: 'INVALID_MESSAGE_ID', message: 'Malformed messageId' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.votePoll) {
                    sendJson(res, 501, { error: { code: 'POLLS_UNSUPPORTED', message: 'Runtime does not support poll voting' } });
                    return;
                }
                const body = await readJsonBody(req, 4096);
                if (!Array.isArray(body.choiceIds)) {
                    sendJson(res, 400, { error: { code: 'INVALID_VOTE', message: 'choiceIds array required' } });
                    return;
                }
                const choiceIds = Array.from(
                    new Set(
                        body.choiceIds.filter(
                            (x): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 100,
                        ),
                    ),
                );
                try {
                    const result = await withTimeout(
                        this._runtime.votePoll(chatId, mediaMsgId, choiceIds),
                        this._sendTimeoutMs,
                        'votePoll',
                    );
                    if (!result.ok) {
                        const status = result.reason === 'poll_not_found' ? 404 : result.reason === 'poll_closed' ? 409 : 400;
                        sendJson(res, status, { error: { code: 'POLL_VOTE_REJECTED', message: result.reason || 'Vote rejected' } });
                        return;
                    }
                    this._messageCache.invalidate(chatId);
                    sendJson(res, 200, { ok: true, chatId, messageId: mediaMsgId, choiceIds });
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    sendJson(res, 502, { error: { code: 'POLL_VOTE_FAILED', message: `Poll vote failed: ${msg}` } });
                }
                return;
            }

            // POST /v1/conversations/:chatId/messages/:messageId/poll-close (webgui-only close own poll)
            if (method === 'POST' && subAction === 'messages' && mediaMsgId !== undefined && msgSubAction === 'poll-close') {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Closing polls requires webgui scope' } });
                    return;
                }
                if (!isValidMessageId(mediaMsgId)) {
                    sendJson(res, 400, { error: { code: 'INVALID_MESSAGE_ID', message: 'Malformed messageId' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.closePoll) {
                    sendJson(res, 501, { error: { code: 'POLLS_UNSUPPORTED', message: 'Runtime does not support closing polls' } });
                    return;
                }
                try {
                    const result = await withTimeout(
                        this._runtime.closePoll(chatId, mediaMsgId),
                        this._sendTimeoutMs,
                        'closePoll',
                    );
                    if (!result.ok) {
                        const status =
                            result.reason === 'poll_not_found'
                                ? 404
                                : result.reason === 'not_poll_creator'
                                  ? 403
                                  : 400;
                        sendJson(res, status, { error: { code: 'POLL_CLOSE_REJECTED', message: result.reason || 'Close rejected' } });
                        return;
                    }
                    this._messageCache.invalidate(chatId);
                    sendJson(res, 200, { ok: true, chatId, messageId: mediaMsgId });
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    sendJson(res, 502, { error: { code: 'POLL_CLOSE_FAILED', message: `Poll close failed: ${msg}` } });
                }
                return;
            }

            // GET /v1/dictation/status (webgui-only secret-free STT readiness & provider catalog)
        if (method === 'GET' && pathname === '/v1/dictation/status') {
            const authz = this._auth.authorizeDictation(principal);
            if (!authz.allowed) {
                sendJson(res, authz.status, { error: { code: authz.code, message: authz.reason } });
                return;
            }
            if (!this._dictation) {
                sendJson(res, 200, {
                    enabled: false,
                    defaultProvider: null,
                    defaultLanguage: 'auto',
                    defaultCleanup: 'clean',
                    providers: [],
                    audio: STT_AUDIO_CONTRACT,
                    activeSessions: 0,
                    maxConcurrentSessions: 0,
                });
                return;
            }
            sendJson(res, 200, this._dictation.getStatus());
            return;
        }

        // GET /v1/ui-prefs and PATCH /v1/ui-prefs (webgui-only cross-device Theme/Mode/Font sync)
        if (pathname === '/v1/ui-prefs' && (method === 'GET' || method === 'PATCH')) {
            if (principal.scope !== 'webgui') {
                sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'UI preferences require webgui scope' } });
                return;
            }
            if (method === 'GET') {
                sendJson(res, 200, this._meta.getUiPrefs());
                return;
            }
            const body = await readJsonBody(req, 4096);
            let theme: string | undefined;
            let font: string | undefined;
            let colorScheme: UiColorScheme | undefined;

            if (body.theme !== undefined) {
                if (typeof body.theme !== 'string' || !this._validThemes.has(body.theme)) {
                    sendJson(res, 400, { error: { code: 'INVALID_UI_PREFS', message: 'Unknown theme id' } });
                    return;
                }
                theme = body.theme;
            }
            if (body.font !== undefined) {
                if (typeof body.font !== 'string' || !this._validFonts.has(body.font)) {
                    sendJson(res, 400, { error: { code: 'INVALID_UI_PREFS', message: 'Unknown font id' } });
                    return;
                }
                font = body.font;
            }
            if (body.colorScheme !== undefined) {
                if (body.colorScheme !== 'system' && body.colorScheme !== 'light' && body.colorScheme !== 'dark') {
                    sendJson(res, 400, {
                        error: { code: 'INVALID_UI_PREFS', message: 'colorScheme must be system, light, or dark' },
                    });
                    return;
                }
                colorScheme = body.colorScheme;
            }

            const { prefs, event } = this._meta.updateUiPrefs({ theme, font, colorScheme });
            this._broadcastEvent(event);
            sendJson(res, 200, prefs);
            return;
        }

            // GET /v1/conversations/:chatId/messages?before=...&around=...&limit=...
            if (method === 'GET' && subAction === 'messages' && mediaMsgId === undefined) {
                const authz = this._auth.authorizeChatAction(principal, 'read', { chatId, isGroup });
                if (!authz.allowed) {
                    sendJson(res, authz.status, { error: { code: authz.code, message: authz.reason } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                const around = url.searchParams.get('around') ?? undefined;
                if (around !== undefined) {
                    if (!isValidMessageId(around)) {
                        sendJson(res, 400, { error: { code: 'INVALID_CURSOR', message: 'Malformed around cursor' } });
                        return;
                    }
                    const rawLimit = Number(url.searchParams.get('limit') ?? 40);
                    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 40;
                    const msgs = this._runtime.getMessagesAround
                        ? await this._runtime.getMessagesAround(chatId, around, limit)
                        : (await this._messageCache.getPage(chatId, { limit })).messages;
                    sendCompressedJson(req, res, 200, { chatId, messages: msgs, count: msgs.length, hasMore: true, around });
                    return;
                }
                const limitRaw = url.searchParams.get('limit');
                const limit = limitRaw === null ? 50 : Number(limitRaw);
                if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
                    sendJson(res, 400, { error: { code: 'INVALID_LIMIT', message: 'limit must be an integer between 1 and 200' } });
                    return;
                }
                const before = url.searchParams.get('before') ?? undefined;
                if (before !== undefined && !isValidMessageId(before)) {
                    sendJson(res, 400, { error: { code: 'INVALID_BEFORE', message: 'Malformed before cursor' } });
                    return;
                }
                const page = await this._messageCache.getPage(chatId, { before, limit });
                sendCompressedJson(req, res, 200, {
                    chatId,
                    messages: page.messages,
                    count: page.messages.length,
                    hasMore: page.hasMore,
                });
                return;
            }

            // POST /v1/conversations/:chatId/messages
            if (method === 'POST' && subAction === 'messages' && mediaMsgId === undefined) {
                const idemKeyRaw = req.headers['idempotency-key'];
                const clientKey = typeof idemKeyRaw === 'string' ? idemKeyRaw.trim() : '';
                if (clientKey.length < 8 || clientKey.length > 128) {
                    sendJson(res, 400, {
                        error: {
                            code: 'MISSING_IDEMPOTENCY_KEY',
                            message: 'Mandatory Idempotency-Key header (8..128 chars) is required',
                        },
                    });
                    return;
                }

                const body = await readJsonBody(req, this._maxBodyBytes);
                const msgType = body.type === undefined ? 'text' : body.type;
                const text = typeof body.text === 'string' ? body.text : '';
                const quoteMessageId = typeof body.quoteMessageId === 'string' ? body.quoteMessageId : undefined;
                const approvalToken = typeof body.approvalToken === 'string' ? body.approvalToken : undefined;

                if (msgType !== 'text' || text.length === 0 || text.length > MAX_TEXT_LENGTH) {
                    sendJson(res, 400, {
                        error: { code: 'INVALID_MESSAGE', message: 'Only non-empty text messages (<=32KiB) are supported' },
                    });
                    return;
                }
                if (quoteMessageId !== undefined && !isValidMessageId(quoteMessageId)) {
                    sendJson(res, 400, { error: { code: 'INVALID_QUOTE_ID', message: 'Malformed quoteMessageId' } });
                    return;
                }

                const payloadHash = computeSendPayloadHash({ chatId, type: 'text', text, quoteMessageId });

                // Check baseline scope BEFORE touching approval consumption or ledger
                let authz = this._auth.authorizeChatAction(principal, 'send', { chatId, isGroup }, false);
                if (!authz.allowed) {
                    if (principal.scope === 'assist' && approvalToken !== undefined) {
                        const consumed = this._meta.consumeApproval(approvalToken, chatId, payloadHash);
                        if (consumed) {
                            authz = this._auth.authorizeChatAction(principal, 'send', { chatId, isGroup }, true);
                        }
                    }
                    if (!authz.allowed) {
                        sendJson(res, authz.status, { error: { code: authz.code, message: authz.reason } });
                        return;
                    }
                }

                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }

                // Atomic idempotency reservation BEFORE invoking Threema sendMessage
                const reservation = this._meta.reserveSend(clientKey, chatId, payloadHash);
                if (reservation.status === 'conflict') {
                    sendJson(res, 409, {
                        error: {
                            code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                            message: 'Idempotency-Key was already used with a different chat or payload',
                        },
                    });
                    return;
                }
                if (reservation.status === 'acked') {
                    sendJson(res, 200, {
                        status: 'acked',
                        replayed: true,
                        chatId,
                        idempotencyKey: clientKey,
                        threemaMessageId: reservation.threemaMsgId,
                    });
                    return;
                }
                if (reservation.status === 'unknown') {
                    sendJson(res, 409, {
                        error: {
                            code: 'IN_FLIGHT_OR_UNKNOWN',
                            message:
                                'Send is already in flight or had an unknown outcome after crash/timeout; reconcile via GET messages before retrying with a new key',
                        },
                    });
                    return;
                }

                // Perform actual Threema dispatch with bounded timeout
                try {
                    const dispatched = await withTimeout(
                        this._runtime.sendTextMessage(chatId, { text, quoteMessageId }),
                        this._sendTimeoutMs,
                        'sendTextMessage',
                    );
                    const storedEvent = this._meta.markSendAckedAndAppendEvent(clientKey, dispatched.threemaMsgId, {
                        type: 'message.sent',
                        chatId,
                        dedupeKey: `sent:${clientKey}`,
                        payload: {
                            chatId,
                            idempotencyKey: clientKey,
                            threemaMessageId: dispatched.threemaMsgId,
                            text,
                            principalId: principal.id,
                        },
                    });
                    this._broadcastEvent(storedEvent);
                    sendJson(res, 200, {
                        status: 'acked',
                        replayed: false,
                        chatId,
                        idempotencyKey: clientKey,
                        threemaMessageId: dispatched.threemaMsgId,
                        eventSeq: storedEvent.seq,
                    });
                } catch (err) {
                    // Timeout or ambiguous transport error -> NEVER revert to 'none'; mark 'unknown'!
                    this._meta.markSendUnknown(clientKey);
                    const message = err instanceof Error ? err.message : 'Send outcome unknown';
                    this._log.error(`[send] key=${clientKey} outcome=unknown: ${message}`);
                    sendJson(res, 504, {
                        error: {
                            code: 'SEND_OUTCOME_UNKNOWN',
                            message: 'Message dispatch timed out or failed ambiguously; check messages before retrying with a new key',
                        },
                    });
                }
                return;
            }

            // POST /v1/conversations/:chatId/files
            if (method === 'POST' && subAction === 'files' && mediaMsgId === undefined) {
                const idemKeyRaw = req.headers['idempotency-key'];
                const clientKey = typeof idemKeyRaw === 'string' ? idemKeyRaw.trim() : '';
                if (clientKey.length < 8 || clientKey.length > 128) {
                    sendJson(res, 400, {
                        error: {
                            code: 'MISSING_IDEMPOTENCY_KEY',
                            message: 'Mandatory Idempotency-Key header (8..128 chars) is required',
                        },
                    });
                    return;
                }

                const body = await readJsonBody(req, MAX_FILE_JSON_BYTES);
                const rawName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
                const fileName = rawName.replace(/[/\\<>:"|?*\x00-\x1f]/g, '_').slice(0, 180) || 'attachment.bin';
                const mediaType =
                    typeof body.mediaType === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(body.mediaType.trim())
                        ? body.mediaType.trim().toLowerCase()
                        : 'application/octet-stream';
                const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64.trim() : '';
                const caption = typeof body.caption === 'string' ? body.caption.slice(0, MAX_TEXT_LENGTH) : undefined;
                const sendAsFile = body.sendAsFile === true;
                const approvalToken = typeof body.approvalToken === 'string' ? body.approvalToken : undefined;

                if (!dataBase64) {
                    sendJson(res, 400, { error: { code: 'INVALID_FILE', message: 'dataBase64 is required' } });
                    return;
                }
                const bytes = Buffer.from(dataBase64, 'base64');
                if (bytes.length === 0 || bytes.length > MAX_FILE_BYTES) {
                    sendJson(res, 413, {
                        error: { code: 'FILE_TOO_LARGE', message: `File size must be between 1 byte and ${MAX_FILE_BYTES} bytes` },
                    });
                    return;
                }

                let thumbnailBytes: Uint8Array | undefined;
                let thumbnailMediaType: string | undefined;
                if (typeof body.thumbnailBase64 === 'string' && body.thumbnailBase64.trim().length > 0) {
                    const thumbBuf = Buffer.from(body.thumbnailBase64.trim(), 'base64');
                    if (thumbBuf.length > 0 && thumbBuf.length <= 512 * 1024) {
                        thumbnailBytes = new Uint8Array(thumbBuf);
                        thumbnailMediaType =
                            typeof body.thumbnailMediaType === 'string' &&
                            /^image\/[a-z0-9.+-]+$/i.test(body.thumbnailMediaType.trim())
                                ? body.thumbnailMediaType.trim().toLowerCase()
                                : 'image/jpeg';
                    }
                }

                let dimensions: { readonly width: number; readonly height: number } | undefined;
                if (
                    body.dimensions &&
                    typeof body.dimensions === 'object' &&
                    typeof (body.dimensions as { width?: unknown }).width === 'number' &&
                    typeof (body.dimensions as { height?: unknown }).height === 'number'
                ) {
                    const w = Math.round((body.dimensions as { width: number }).width);
                    const h = Math.round((body.dimensions as { height: number }).height);
                    if (w > 0 && h > 0 && w <= 20000 && h <= 20000) {
                        dimensions = { width: w, height: h };
                    }
                }

                const bytesView = new Uint8Array(bytes);
                const payloadHash = computeFilePayloadHash({
                    chatId,
                    fileName,
                    mediaType,
                    caption,
                    bytes: bytesView,
                });

                let authz = this._auth.authorizeChatAction(principal, 'send', { chatId, isGroup }, false);
                if (!authz.allowed) {
                    if (principal.scope === 'assist' && approvalToken !== undefined) {
                        const consumed = this._meta.consumeApproval(approvalToken, chatId, payloadHash);
                        if (consumed) {
                            authz = this._auth.authorizeChatAction(principal, 'send', { chatId, isGroup }, true);
                        }
                    }
                    if (!authz.allowed) {
                        sendJson(res, authz.status, { error: { code: authz.code, message: authz.reason } });
                        return;
                    }
                }

                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }

                const reservation = this._meta.reserveSend(clientKey, chatId, payloadHash);
                if (reservation.status === 'conflict') {
                    sendJson(res, 409, {
                        error: {
                            code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                            message: 'Idempotency-Key was already used with a different chat or file payload',
                        },
                    });
                    return;
                }
                if (reservation.status === 'acked') {
                    sendJson(res, 200, {
                        status: 'acked',
                        replayed: true,
                        chatId,
                        idempotencyKey: clientKey,
                        threemaMessageId: reservation.threemaMsgId,
                    });
                    return;
                }
                if (reservation.status === 'unknown') {
                    sendJson(res, 409, {
                        error: {
                            code: 'IN_FLIGHT_OR_UNKNOWN',
                            message: 'File send is already in flight or had an unknown outcome; reconcile before retrying with a new key',
                        },
                    });
                    return;
                }

                const duration =
                    typeof body.duration === 'number' && Number.isFinite(body.duration) && body.duration > 0 && body.duration <= 86400
                        ? body.duration
                        : undefined;

                try {
                    const dispatched = await withTimeout(
                        this._runtime.sendFileMessage(chatId, {
                            bytes: bytesView,
                            fileName,
                            mediaType,
                            caption: caption && caption.length > 0 ? caption : undefined,
                            sendAsFile,
                            dimensions,
                            thumbnailBytes,
                            thumbnailMediaType,
                            duration,
                        }),
                        Math.max(this._sendTimeoutMs, 30_000),
                        'sendFileMessage',
                    );
                    const storedEvent = this._meta.markSendAckedAndAppendEvent(clientKey, dispatched.threemaMsgId, {
                        type: 'message.sent',
                        chatId,
                        dedupeKey: `sent:${clientKey}`,
                        payload: {
                            chatId,
                            idempotencyKey: clientKey,
                            threemaMessageId: dispatched.threemaMsgId,
                            fileName,
                            mediaType,
                            sizeInBytes: bytesView.length,
                            caption: caption ?? '',
                            principalId: principal.id,
                        },
                    });
                    this._broadcastEvent(storedEvent);
                    sendJson(res, 200, {
                        status: 'acked',
                        replayed: false,
                        chatId,
                        idempotencyKey: clientKey,
                        threemaMessageId: dispatched.threemaMsgId,
                        eventSeq: storedEvent.seq,
                    });
                } catch (err) {
                    this._meta.markSendUnknown(clientKey);
                    const message = err instanceof Error ? err.message : 'File send outcome unknown';
                    this._log.error(`[send-file] key=${clientKey} outcome=unknown: ${message}`);
                    sendJson(res, 504, {
                        error: {
                            code: 'SEND_OUTCOME_UNKNOWN',
                            message: 'File dispatch timed out or failed ambiguously; check messages before retrying with a new key',
                        },
                    });
                }
                return;
            }

            // POST /v1/conversations/:chatId/pin (webgui-only)
            if (method === 'POST' && subAction === 'pin' && mediaMsgId === undefined) {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Pinning conversations requires webgui scope' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.setConversationPinned) {
                    sendJson(res, 501, { error: { code: 'PIN_UNSUPPORTED', message: 'Runtime does not support pinning' } });
                    return;
                }
                const body = await readJsonBody(req, 1024);
                const pinned = typeof body.pinned === 'boolean' ? body.pinned : !conv.pinned;
                const result = await withTimeout(this._runtime.setConversationPinned(chatId, pinned), this._sendTimeoutMs, 'setConversationPinned');
                if (!result.ok) {
                    sendJson(res, 400, { error: { code: 'PIN_REJECTED', message: result.reason || 'Pin failed' } });
                    return;
                }
                sendJson(res, 200, { ok: true, chatId, pinned });
                return;
            }

            // POST /v1/conversations/:chatId/archive (webgui-only)
            if (method === 'POST' && subAction === 'archive' && mediaMsgId === undefined) {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Archiving conversations requires webgui scope' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.setConversationArchived) {
                    sendJson(res, 501, { error: { code: 'ARCHIVE_UNSUPPORTED', message: 'Runtime does not support archiving' } });
                    return;
                }
                const body = await readJsonBody(req, 1024);
                const archived = typeof body.archived === 'boolean' ? body.archived : !conv.archived;
                const result = await withTimeout(this._runtime.setConversationArchived(chatId, archived), this._sendTimeoutMs, 'setConversationArchived');
                if (!result.ok) {
                    sendJson(res, 400, { error: { code: 'ARCHIVE_REJECTED', message: result.reason || 'Archive failed' } });
                    return;
                }
                sendJson(res, 200, { ok: true, chatId, archived });
                return;
            }

            // POST /v1/conversations/:chatId/clear (webgui-only clear all messages in chat)
            if (method === 'POST' && subAction === 'clear' && mediaMsgId === undefined) {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Clearing conversations requires webgui scope' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.clearConversation) {
                    sendJson(res, 501, { error: { code: 'CLEAR_UNSUPPORTED', message: 'Runtime does not support clearing conversations' } });
                    return;
                }
                const result = await withTimeout(this._runtime.clearConversation(chatId), this._sendTimeoutMs, 'clearConversation');
                if (!result.ok) {
                    sendJson(res, 400, { error: { code: 'CLEAR_REJECTED', message: result.reason || 'Clear failed' } });
                    return;
                }
                this._messageCache.invalidate(chatId);
                const starClearedEv = this._meta.removeStarredForChat(chatId);
                if (starClearedEv) this._broadcastEvent(starClearedEv);
                sendJson(res, 200, { ok: true, chatId });
                return;
            }

            // POST /v1/conversations/:chatId/typing (webgui-only send typing indicator)
            if (method === 'POST' && subAction === 'typing' && mediaMsgId === undefined) {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Typing indicator requires webgui scope' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                const body = await readJsonBody(req, 1024);
                const isTyping = Boolean(body.isTyping);
                if (this._runtime.sendTyping) {
                    await withTimeout(this._runtime.sendTyping(chatId, isTyping), 5000, 'sendTyping').catch(() => undefined);
                }
                sendJson(res, 200, { ok: true, chatId, isTyping });
                return;
            }

            // PATCH /v1/conversations/:chatId/contact (webgui-only edit contact first/last name)
            if (method === 'PATCH' && subAction === 'contact' && mediaMsgId === undefined) {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Editing contacts requires webgui scope' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.editContact) {
                    sendJson(res, 501, { error: { code: 'CONTACTS_UNSUPPORTED', message: 'Contact editing unsupported' } });
                    return;
                }
                const body = await readJsonBody(req, 4096);
                const firstName = typeof body.firstName === 'string' ? body.firstName.trim().slice(0, 80) : undefined;
                const lastName = typeof body.lastName === 'string' ? body.lastName.trim().slice(0, 80) : undefined;
                const result = await withTimeout(
                    this._runtime.editContact(chatId, { firstName, lastName }),
                    this._sendTimeoutMs,
                    'editContact',
                );
                if (!result.ok) {
                    sendJson(res, 400, { error: { code: 'CONTACT_EDIT_FAILED', message: result.reason || 'Failed' } });
                    return;
                }
                sendJson(res, 200, { ok: true, chatId });
                return;
            }

            // PATCH /v1/conversations/:chatId/group (webgui-only rename or update members)
            if (method === 'PATCH' && subAction === 'group' && mediaMsgId === undefined) {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Updating groups requires webgui scope' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.updateGroup) {
                    sendJson(res, 501, { error: { code: 'GROUPS_UNSUPPORTED', message: 'Group updates unsupported' } });
                    return;
                }
                const body = await readJsonBody(req, 16_384);
                const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) : undefined;
                const memberIdentities = Array.isArray(body.memberIdentities)
                    ? body.memberIdentities
                          .filter((m): m is string => typeof m === 'string' && /^[A-Z0-9*][A-Z0-9]{7}$/i.test(m.trim()))
                          .map((m) => m.trim().toUpperCase())
                    : undefined;
                const removeMemberIdentity =
                    typeof body.removeMemberIdentity === 'string' &&
                    /^[A-Z0-9*][A-Z0-9]{7}$/i.test(body.removeMemberIdentity.trim())
                        ? body.removeMemberIdentity.trim().toUpperCase()
                        : undefined;
                const result = await withTimeout(
                    this._runtime.updateGroup(chatId, { name, memberIdentities, removeMemberIdentity }),
                    Math.max(this._sendTimeoutMs, 20_000),
                    'updateGroup',
                );
                if (!result.ok) {
                    sendJson(res, 400, { error: { code: 'GROUP_UPDATE_FAILED', message: result.reason || 'Failed' } });
                    return;
                }
                sendJson(res, 200, { ok: true, chatId });
                return;
            }

            // POST /v1/conversations/:chatId/group/leave | disband
            if (method === 'POST' && subAction === 'group' && (mediaMsgId === 'leave' || mediaMsgId === 'disband') && msgSubAction === undefined) {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Group membership actions require webgui scope' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                const body = await readJsonBody(req, 1024);
                const deleteAfter = Boolean(body.deleteAfter);
                if (mediaMsgId === 'leave') {
                    if (!this._runtime.leaveGroup) {
                        sendJson(res, 501, { error: { code: 'GROUPS_UNSUPPORTED', message: 'Leaving groups unsupported' } });
                        return;
                    }
                    const result = await withTimeout(this._runtime.leaveGroup(chatId, deleteAfter), this._sendTimeoutMs, 'leaveGroup');
                    if (!result.ok) {
                        sendJson(res, 400, { error: { code: 'GROUP_LEAVE_FAILED', message: result.reason || 'Failed' } });
                        return;
                    }
                    sendJson(res, 200, { ok: true, chatId, action: 'leave' });
                    return;
                }
                if (!this._runtime.disbandGroup) {
                    sendJson(res, 501, { error: { code: 'GROUPS_UNSUPPORTED', message: 'Disbanding groups unsupported' } });
                    return;
                }
                const result = await withTimeout(this._runtime.disbandGroup(chatId, deleteAfter), this._sendTimeoutMs, 'disbandGroup');
                if (!result.ok) {
                    sendJson(res, 400, { error: { code: 'GROUP_DISBAND_FAILED', message: result.reason || 'Failed' } });
                    return;
                }
                sendJson(res, 200, { ok: true, chatId, action: 'disband' });
                return;
            }

            // DELETE /v1/conversations/:chatId/group (delete left group)
            if (method === 'DELETE' && subAction === 'group' && mediaMsgId === undefined) {
                if (principal.scope !== 'webgui') {
                    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Deleting groups requires webgui scope' } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                if (!this._runtime.deleteLeftGroup) {
                    sendJson(res, 501, { error: { code: 'GROUPS_UNSUPPORTED', message: 'Deleting groups unsupported' } });
                    return;
                }
                const result = await withTimeout(this._runtime.deleteLeftGroup(chatId), this._sendTimeoutMs, 'deleteLeftGroup');
                if (!result.ok) {
                    sendJson(res, 400, { error: { code: 'GROUP_DELETE_FAILED', message: result.reason || 'Failed' } });
                    return;
                }
                this._messageCache.invalidate(chatId);
                const starClearedEv = this._meta.removeStarredForChat(chatId);
                if (starClearedEv) this._broadcastEvent(starClearedEv);
                sendJson(res, 200, { ok: true, chatId });
                return;
            }

            // POST /v1/conversations/:chatId/read
            if (method === 'POST' && subAction === 'read' && mediaMsgId === undefined) {
                const authz = this._auth.authorizeChatAction(principal, 'read', { chatId, isGroup });
                if (!authz.allowed) {
                    sendJson(res, authz.status, { error: { code: authz.code, message: authz.reason } });
                    return;
                }
                if (!conv) {
                    sendJson(res, 404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } });
                    return;
                }
                await this._runtime.markRead(chatId);
                sendJson(res, 200, { ok: true, chatId });
                return;
            }
        }

        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `No route for ${method} ${pathname}` } });
    }
}
