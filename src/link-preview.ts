import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici';

export interface LinkPreviewResult {
    readonly url: string;
    readonly canonicalUrl?: string;
    readonly kind: 'youtube' | 'x' | 'web';
    readonly title: string;
    readonly author?: string;
    readonly siteName?: string;
    readonly description?: string;
    readonly timestampSec?: number;
    readonly formattedText: string;
}

export interface ResolvedAddress {
    readonly address: string;
    readonly family: 4 | 6;
}

export type AddressResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface LinkPreviewHttpResponse {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: Uint8Array;
}

export type SafeFetchFn = (
    url: URL,
    options: {
        readonly method?: 'GET' | 'POST';
        readonly headers: Record<string, string>;
        readonly body?: string;
        readonly maxBytes: number;
        readonly signal: AbortSignal;
        readonly stopAtEndHead?: boolean;
    },
) => Promise<LinkPreviewHttpResponse>;

export interface LinkPreviewServiceOptions {
    readonly timeoutMs?: number;
    readonly youtubeContextTimeoutMs?: number;
    readonly maxBodyBytes?: number;
    readonly maxRedirects?: number;
    readonly cacheTtlMs?: number;
    readonly maxCacheEntries?: number;
    readonly maxConcurrent?: number;
    readonly resolveAddresses?: AddressResolver;
    readonly customFetch?: SafeFetchFn;
    readonly now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 4_500;
const DEFAULT_YOUTUBE_CONTEXT_TIMEOUT_MS = 1_600;
const DEFAULT_MAX_BODY_BYTES = 160 * 1024;
const YOUTUBE_PLAYER_MAX_BYTES = 512 * 1024;
const YOUTUBE_CAPTIONS_MAX_BYTES = 256 * 1024;
const YOUTUBE_CACHE_MAX_ENTRIES = 64;
const YOUTUBE_CIRCUIT_FAILURE_THRESHOLD = 3;
const YOUTUBE_CIRCUIT_COOLDOWN_MS = 60_000;
const YOUTUBE_INNERTUBE_USER_AGENT = 'com.google.android.youtube/20.10.38 (Linux; U; Android 14)';
const YOUTUBE_INNERTUBE_CLIENT_VERSION = '20.10.38';
const DEFAULT_MAX_REDIRECTS = 4;
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_CACHE_ENTRIES = 128;
const DEFAULT_MAX_CONCURRENT = 4;
const MAX_URL_LENGTH = 2048;

const PREVIEW_USER_AGENT = 'Mozilla/5.0 (compatible; dreimal-link-preview/1.0)';

const BLOCKED_HOSTNAME_SUFFIXES = [
    '.localhost',
    '.local',
    '.localdomain',
    '.internal',
    '.lan',
    '.home',
    '.home.arpa',
    '.domain',
    '.ts.net',
    '.invalid',
    '.test',
];

const BLOCKED_HOSTNAMES = new Set([
    'localhost',
    'ip6-localhost',
    'ip6-loopback',
    'broadcasthost',
    'metadata.google.internal',
    'metadata',
]);

const BOILERPLATE_TITLES = new Set([
    'just a moment...',
    'just a moment',
    'attention required! | cloudflare',
    'attention required!',
    'access denied',
    '403 forbidden',
    '404 not found',
    'page not found',
    'not found',
    'enable javascript',
    'javascript is not available',
    'robot check',
    'verify you are human',
    'checking your browser',
    'are you a robot?',
    'pardon our interruption',
    'security check',
    'sign in',
    'log in',
    'login',
    'consent',
    'before you continue',
    'before you continue to youtube',
    'bevor sie zu youtube weitergehen',
    'bevor sie zu google weitergehen',
]);

const BOILERPLATE_DESC_PATTERNS = [
    /^javascript is (?:not available|disabled|required)/i,
    /^please enable javascript/i,
    /^enable javascript/i,
    /^we use cookies/i,
    /^wir verwenden cookies/i,
    /^sign in to /i,
    /^log in to /i,
];

const NAMED_HTML_ENTITIES: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    '#39': "'",
    nbsp: ' ',
    ensp: ' ',
    emsp: ' ',
    thinsp: ' ',
    shy: '',
    ndash: '–',
    mdash: '—',
    hellip: '…',
    lsquo: '‘',
    rsquo: '’',
    sbquo: '‚',
    ldquo: '“',
    rdquo: '”',
    bdquo: '„',
    laquo: '«',
    raquo: '»',
    bull: '•',
    middot: '·',
    copy: '©',
    reg: '®',
    trade: '™',
    euro: '€',
    auml: 'ä',
    ouml: 'ö',
    uuml: 'ü',
    Auml: 'Ä',
    Ouml: 'Ö',
    Uuml: 'Ü',
    szlig: 'ß',
    eacute: 'é',
    egrave: 'è',
    aacute: 'á',
    agrave: 'à',
    ntilde: 'ñ',
    ccedil: 'ç',
};

export function decodeHtmlEntities(input: string): string {
    if (!input.includes('&')) return input;
    return input.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,15});/g, (full, entity: string) => {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
            const code = Number.parseInt(entity.slice(2), 16);
            if (Number.isInteger(code) && code >= 0x20 && code <= 0x10ffff) {
                try {
                    return String.fromCodePoint(code);
                } catch {
                    return full;
                }
            }
            return '';
        }
        if (entity.startsWith('#')) {
            const code = Number.parseInt(entity.slice(1), 10);
            if (Number.isInteger(code) && code >= 0x20 && code <= 0x10ffff) {
                try {
                    return String.fromCodePoint(code);
                } catch {
                    return full;
                }
            }
            return '';
        }
        const mapped = NAMED_HTML_ENTITIES[entity];
        return mapped !== undefined ? mapped : full;
    });
}

export function cleanWhitespace(input: string): string {
    return input
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200D\uFEFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

export function truncateText(input: string, maxLen: number): string {
    const clean = cleanWhitespace(input);
    if (clean.length <= maxLen) return clean;
    const slice = clean.slice(0, maxLen);
    // Prefer ending at a clean sentence boundary if reasonably close to maxLen
    const sentenceEnd = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '));
    if (sentenceEnd >= Math.floor(maxLen * 0.55)) {
        return slice.slice(0, sentenceEnd + 1).trim();
    }
    const lastSpace = slice.lastIndexOf(' ');
    const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
    return `${cut.replace(/[,;:\-–—]+$/u, '').trim()}…`;
}

function sanitizeBoldTitle(title: string): string {
    // Threema renders *text* as bold; inner asterisks or newlines break formatting.
    return cleanWhitespace(title).replace(/\*/g, '·');
}

export function isBlockedHostname(rawHostname: string): boolean {
    const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!host) return true;
    if (BLOCKED_HOSTNAMES.has(host)) return true;
    for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
        if (host.endsWith(suffix)) return true;
    }
    // Single-label hostnames (no dot) cannot be public internet domains (unless numeric IP handled separately)
    if (net.isIP(host) === 0 && !host.includes('.')) {
        return true;
    }
    return false;
}

function isBlockedIpv4Tuple(a: number, b: number, c: number, d: number): boolean {
    if (a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255) return true;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
    if (a === 127) return true; // 127.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (Link-Local / Cloud Metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
    if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
    if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
    return false;
}

function parseIpv6Hextets(raw: string): number[] | null {
    const clean = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? '';
    if (!clean) return null;

    let work = clean;
    let embeddedIpv4: [number, number] | null = null;

    const lastColon = work.lastIndexOf(':');
    if (lastColon >= 0 && work.slice(lastColon + 1).includes('.')) {
        const v4 = work.slice(lastColon + 1);
        if (net.isIPv4(v4)) {
            const octets = v4.split('.').map((p) => Number.parseInt(p, 10));
            embeddedIpv4 = [(octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!];
            work = work.slice(0, lastColon);
            if (work.endsWith(':')) {
                work += ':'; // preserve '::'
            }
        } else {
            return null;
        }
    }

    const doubleColonParts = work.split('::');
    if (doubleColonParts.length > 2) return null;

    const left = doubleColonParts[0] ? doubleColonParts[0].split(':').filter((s) => s.length > 0) : [];
    const right =
        doubleColonParts.length === 2 && doubleColonParts[1]
            ? doubleColonParts[1].split(':').filter((s) => s.length > 0)
            : [];

    const targetTotal = embeddedIpv4 ? 6 : 8;
    const missing = targetTotal - (left.length + right.length);
    if (doubleColonParts.length === 1 && missing !== 0) return null;
    if (doubleColonParts.length === 2 && missing < 0) return null;

    const hextets: number[] = [];
    for (const part of left) {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        hextets.push(Number.parseInt(part, 16));
    }
    if (doubleColonParts.length === 2) {
        for (let i = 0; i < missing; i++) hextets.push(0);
    }
    for (const part of right) {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        hextets.push(Number.parseInt(part, 16));
    }
    if (embeddedIpv4) {
        hextets.push(embeddedIpv4[0], embeddedIpv4[1]);
    }
    return hextets.length === 8 ? hextets : null;
}

export function isBlockedIpAddress(rawIp: string): boolean {
    const ip = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0] ?? '';
    const family = net.isIP(ip);
    if (family === 4) {
        const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
        if (parts.length !== 4) return true;
        return isBlockedIpv4Tuple(parts[0]!, parts[1]!, parts[2]!, parts[3]!);
    }
    if (family === 6) {
        const h = parseIpv6Hextets(ip);
        if (!h) return true;
        // IPv4-mapped ::ffff:0:0/96 -> delegate to IPv4 rules
        if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
            return isBlockedIpv4Tuple(h[6]! >> 8, h[6]! & 0xff, h[7]! >> 8, h[7]! & 0xff);
        }
        // Well-known NAT64 64:ff9b::/96 -> delegate to embedded IPv4 rules
        if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
            return isBlockedIpv4Tuple(h[6]! >> 8, h[6]! & 0xff, h[7]! >> 8, h[7]! & 0xff);
        }
        // Fail-closed: only allow global unicast 2000::/3
        if ((h[0]! & 0xe000) !== 0x2000) {
            return true;
        }
        // Block documentation 2001:db8::/32 and benchmarking 2001:2::/48
        if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
        if (h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0x0000) return true;
        // Block Teredo 2001:0::/32 and 6to4 2002::/16 (can tunnel private IPv4)
        if (h[0] === 0x2001 && h[1] === 0x0000) return true;
        if (h[0] === 0x2002) return true;
        return false;
    }
    return true;
}

export function validatePreviewTargetUrl(rawUrl: string): URL | null {
    const trimmed = rawUrl.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH) return null;
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
    }
    if (parsed.username || parsed.password) {
        return null;
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!hostname) return null;
    if (net.isIP(hostname) !== 0) {
        if (isBlockedIpAddress(hostname)) return null;
    } else if (isBlockedHostname(hostname)) {
        return null;
    }
    // Strip fragment (irrelevant for server fetch, keeps cache keys clean)
    parsed.hash = '';
    return parsed;
}

export interface YouTubeTarget {
    readonly videoId: string;
    readonly canonicalWatchUrl: string;
    readonly timestampSec?: number;
}

export interface YouTubeChapter {
    readonly startSec: number;
    readonly title: string;
}

/**
 * Parse a YouTube timestamp query parameter (`t` or `start`), e.g. `424`, `424s`, `7m4s`, `1h2m3s`.
 * Returns null for zero, negative, malformed, or implausibly large (>24h) values.
 */
export function parseYouTubeTimestampSeconds(raw: string | null | undefined): number | null {
    if (!raw) return null;
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed.length > 24) return null;

    let totalSeconds: number;
    if (/^\d+s?$/.test(trimmed)) {
        totalSeconds = Number.parseInt(trimmed.replace(/s$/, ''), 10);
    } else {
        const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(trimmed);
        if (!m || (!m[1] && !m[2] && !m[3])) return null;
        const h = m[1] ? Number.parseInt(m[1], 10) : 0;
        const min = m[2] ? Number.parseInt(m[2], 10) : 0;
        const sec = m[3] ? Number.parseInt(m[3], 10) : 0;
        totalSeconds = h * 3600 + min * 60 + sec;
    }

    if (!Number.isSafeInteger(totalSeconds) || totalSeconds <= 0 || totalSeconds > 86_400) {
        return null;
    }
    return totalSeconds;
}

export function formatTimestampHms(totalSeconds: number): string {
    const safe = Math.max(0, Math.floor(totalSeconds));
    const h = Math.floor(safe / 3600);
    const m = Math.floor((safe % 3600) / 60);
    const s = safe % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function extractYouTubeTarget(parsed: URL): YouTubeTarget | null {
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    let videoId: string | null = null;
    if (host === 'youtu.be') {
        const seg = parsed.pathname.split('/').filter(Boolean)[0];
        if (seg && /^[A-Za-z0-9_-]{6,20}$/.test(seg)) {
            videoId = seg;
        }
    } else if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
        if (parsed.pathname === '/watch') {
            const v = parsed.searchParams.get('v');
            if (v && /^[A-Za-z0-9_-]{6,20}$/.test(v)) {
                videoId = v;
            }
        } else {
            const m = /^\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{6,20})(?:\/|$)/.exec(parsed.pathname);
            if (m && m[1]) {
                videoId = m[1];
            }
        }
    }
    if (!videoId) return null;
    const timestampSec =
        parseYouTubeTimestampSeconds(parsed.searchParams.get('t')) ??
        parseYouTubeTimestampSeconds(parsed.searchParams.get('start')) ??
        undefined;
    return {
        videoId,
        canonicalWatchUrl: `https://www.youtube.com/watch?v=${videoId}`,
        ...(timestampSec !== undefined ? { timestampSec } : {}),
    };
}

export function extractYouTubeWatchUrl(parsed: URL): string | null {
    return extractYouTubeTarget(parsed)?.canonicalWatchUrl ?? null;
}

/**
 * Extract structured chapter markers from a YouTube video description.
 * Follows YouTube's chapter convention: >=2 monotonically increasing timestamps starting near 0:00.
 */
export function parseYouTubeChapters(description: string): readonly YouTubeChapter[] {
    if (!description) return [];
    const lines = description.split(/\r?\n/);
    const chapters: YouTubeChapter[] = [];
    const lineRe = /^\s*[[(]?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[\])]?\s*(?:[-–—:|•·]\s*|\s+)(.+?)\s*$/;

    for (const line of lines) {
        const m = lineRe.exec(line);
        if (!m) continue;
        const h = m[1] ? Number.parseInt(m[1], 10) : 0;
        const min = Number.parseInt(m[2]!, 10);
        const sec = Number.parseInt(m[3]!, 10);
        if (min >= 60 || sec >= 60) continue;
        const startSec = h * 3600 + min * 60 + sec;
        const title = cleanWhitespace(m[4] ?? '').replace(/^[-–—:|•·\s]+/, '');
        if (!title || title.length < 2) continue;
        if (chapters.length > 0 && startSec < chapters[chapters.length - 1]!.startSec) {
            continue;
        }
        chapters.push({ startSec, title: truncateText(title, 100) });
    }

    if (chapters.length < 2 || chapters[0]!.startSec > 15) {
        return [];
    }
    return chapters;
}

export function findChapterAtTimestamp(
    chapters: readonly YouTubeChapter[],
    timestampSec: number,
): YouTubeChapter | null {
    let matched: YouTubeChapter | null = null;
    for (const ch of chapters) {
        if (ch.startSec <= timestampSec) {
            matched = ch;
        } else {
            break;
        }
    }
    return matched;
}

function isCaptionSoundCueOnly(text: string): boolean {
    return /^(?:\[[^\]]{1,40}\]|\([^)]{1,40}\)|♪+)(?:\s*(?:\[[^\]]{1,40}\]|\([^)]{1,40}\)|♪+))*$/u.test(text);
}

interface CaptionCue {
    readonly startSec: number;
    readonly endSec: number;
    readonly text: string;
}

interface CaptionSentence {
    readonly startSec: number;
    readonly endSec: number;
    readonly text: string;
    readonly completeStart: boolean;
    readonly completeEnd: boolean;
}

const ABBREVIATION_END_RE = /(?:^|\s)(?:\p{L}|z\.?\s*B|Dr|Mr|Mrs|Ms|Prof|Nr|bzw|usw|ca|vgl|etc|St|vs|e\.?\s*g|i\.?\s*e)\.$/iu;
const SENTENCE_TERMINAL_RE = /(?<!\.)[.!?]["”„“'»«)]*$/;

function isSentenceTerminal(fragment: string): boolean {
    const trimmed = fragment.trim();
    if (!trimmed) return false;
    // Ellipsis ("...") is usually an interrupted thought in ASR, not a clean sentence boundary.
    if (trimmed.endsWith('...') || trimmed.endsWith('…')) return false;
    if (!SENTENCE_TERMINAL_RE.test(trimmed)) return false;
    if (ABBREVIATION_END_RE.test(trimmed)) return false;
    return true;
}

function truncateAtClauseOrWord(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    const budget = Math.max(20, maxChars - 1);
    const slice = text.slice(0, budget);
    // Prefer a natural clause boundary if it preserves at least 55% of the budget.
    const minClausePos = Math.floor(budget * 0.55);
    let clausePos = -1;
    for (const sep of ['; ', ' — ', ' – ', ', ']) {
        const idx = slice.lastIndexOf(sep);
        if (idx >= minClausePos && idx > clausePos) {
            clausePos = idx;
        }
    }
    if (clausePos >= minClausePos) {
        return `${slice.slice(0, clausePos).trimEnd()}…`;
    }
    const wordPos = slice.lastIndexOf(' ');
    const cut = wordPos >= Math.floor(budget * 0.4) ? slice.slice(0, wordPos) : slice;
    return `${cut.replace(/[,;:\s]+$/u, '')}…`;
}

function parseCaptionCues(xml: string): readonly CaptionCue[] {
    const cues: CaptionCue[] = [];

    // Standard timedtext format: <text start="415.2" dur="3.1">...</text>
    const textRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let m: RegExpExecArray | null;
    while ((m = textRe.exec(xml)) !== null) {
        const attrs = m[1] ?? '';
        const startMatch = /\bstart="([^"]+)"/i.exec(attrs);
        if (!startMatch) continue;
        const startSec = Number.parseFloat(startMatch[1]!);
        if (!Number.isFinite(startSec)) continue;
        const durMatch = /\bdur="([^"]+)"/i.exec(attrs);
        const durSec = durMatch ? Math.max(0, Number.parseFloat(durMatch[1]!) || 0) : 0;
        const raw = decodeHtmlEntities(m[2]!.replace(/<[^>]+>/g, ' '));
        const text = cleanWhitespace(raw);
        if (text && !isCaptionSoundCueOnly(text)) {
            cues.push({ startSec, endSec: startSec + durSec, text });
        }
    }

    // Fallback srv3 format: <p t="415200" d="3100"><s>...</s></p>
    if (cues.length === 0) {
        const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
        while ((m = pRe.exec(xml)) !== null) {
            const attrs = m[1] ?? '';
            const tMatch = /\bt="(\d+)"/i.exec(attrs);
            if (!tMatch) continue;
            const startMs = Number.parseInt(tMatch[1]!, 10);
            if (!Number.isFinite(startMs)) continue;
            const dMatch = /\bd="(\d+)"/i.exec(attrs);
            const durMs = dMatch ? Math.max(0, Number.parseInt(dMatch[1]!, 10) || 0) : 0;
            const raw = decodeHtmlEntities(m[2]!.replace(/<[^>]+>/g, ' '));
            const text = cleanWhitespace(raw);
            if (text && !isCaptionSoundCueOnly(text)) {
                cues.push({ startSec: startMs / 1000, endSec: (startMs + durMs) / 1000, text });
            }
        }
    }

    return cues;
}

function buildCaptionSentences(
    slice: readonly CaptionCue[],
    startsAtVideoBegin: boolean,
    endsAtVideoEnd: boolean,
): readonly CaptionSentence[] {
    const sentences: CaptionSentence[] = [];
    let curText = '';
    let curStart = 0;
    let curEnd = 0;
    let curCompleteStart = startsAtVideoBegin;
    let prevCueEnd = -1;

    const flush = (completeEnd: boolean): void => {
        const cleaned = cleanWhitespace(curText.replace(/\s+([,.;:!?])/g, '$1'));
        if (cleaned) {
            sentences.push({
                startSec: curStart,
                endSec: curEnd,
                text: cleaned,
                completeStart: curCompleteStart,
                completeEnd: completeEnd || isSentenceTerminal(cleaned),
            });
        }
        curText = '';
        curStart = 0;
        curEnd = 0;
        curCompleteStart = completeEnd;
    };

    for (const cue of slice) {
        // Normalize ASR punctuation spacing and glued ellipses ("man...Wenn" -> "man... Wenn")
        const normalized = cue.text
            .replace(/\.{3}(?=\p{L})/gu, '... ')
            .replace(/\s+([,.;:!?])/g, '$1');

        // Long silence gap (>= 1.8s) acts as a fallback boundary for unpunctuated captions
        if (curText && prevCueEnd >= 0 && cue.startSec - prevCueEnd >= 1.8) {
            flush(isSentenceTerminal(curText));
        }

        // Split on speaker changes (">>") first
        const speakerParts = normalized.split(/\s*>>\s*/);
        for (let spIdx = 0; spIdx < speakerParts.length; spIdx++) {
            if (spIdx > 0) {
                if (curText) flush(isSentenceTerminal(curText));
                curCompleteStart = true;
            }
            const part = speakerParts[spIdx]!.trim();
            if (!part) continue;

            // Split within the cue on sentence-ending punctuation followed by whitespace
            const words = part.split(/\s+/);
            for (const word of words) {
                if (!curText) {
                    curStart = cue.startSec;
                }
                curText = curText ? `${curText} ${word}` : word;
                curEnd = Math.max(cue.endSec, cue.startSec);

                if (isSentenceTerminal(curText)) {
                    flush(true);
                }
            }
        }
        prevCueEnd = Math.max(cue.endSec, cue.startSec);
    }

    if (curText) {
        flush(endsAtVideoEnd || isSentenceTerminal(curText));
    }
    return sentences;
}

/**
 * Extract a short, sentence-aligned caption excerpt around `timestampSec` from YouTube timedtext or srv3 XML.
 * Avoids starting or ending mid-sentence whenever punctuation or speaker boundaries are available.
 */
export function extractTimedTextExcerpt(xml: string, timestampSec: number, maxChars = 220): string | null {
    if (!xml || timestampSec <= 0) return null;
    const cues = parseCaptionCues(xml);
    if (cues.length === 0) return null;

    const selectSlice = (beforeSec: number, afterSec: number) => {
        const minT = Math.max(0, timestampSec - beforeSec);
        const maxT = timestampSec + afterSec;
        let firstIdx = -1;
        let lastIdx = -1;
        for (let i = 0; i < cues.length; i++) {
            const c = cues[i]!;
            if (c.startSec >= minT && c.startSec <= maxT) {
                if (firstIdx === -1) firstIdx = i;
                lastIdx = i;
            }
        }
        if (firstIdx === -1) return null;
        const startsAtCleanBoundary =
            firstIdx === 0 ||
            isSentenceTerminal(cues[firstIdx - 1]!.text) ||
            cues[firstIdx]!.startSec - cues[firstIdx - 1]!.endSec >= 1.8;
        return {
            slice: cues.slice(firstIdx, lastIdx + 1),
            startsAtVideoBegin: startsAtCleanBoundary,
            endsAtVideoEnd: lastIdx === cues.length - 1,
        };
    };

    const window = selectSlice(25, 45) ?? selectSlice(45, 65);
    if (!window) return null;

    const allSentences = buildCaptionSentences(window.slice, window.startsAtVideoBegin, window.endsAtVideoEnd);
    if (allSentences.length === 0) return null;

    // Prefer complete sentences (neither clipped at start nor at end) near the timestamp.
    const completeNearby = allSentences.filter(
        (s) => s.completeStart && s.completeEnd && s.startSec <= timestampSec + 18 && s.endSec >= timestampSec - 18,
    );
    const pool = completeNearby.length > 0 ? completeNearby : allSentences;

    // Pick anchor sentence: spanning timestampSec, else first starting shortly after, else nearest.
    let anchorIdx = pool.findIndex((s) => s.startSec <= timestampSec && s.endSec >= timestampSec);
    if (anchorIdx === -1) {
        anchorIdx = pool.findIndex((s) => s.startSec >= timestampSec && s.startSec <= timestampSec + 8);
    }
    if (anchorIdx === -1) {
        let bestDist = Number.POSITIVE_INFINITY;
        for (let i = 0; i < pool.length; i++) {
            const s = pool[i]!;
            const dist = Math.min(Math.abs(s.startSec - timestampSec), Math.abs(s.endSec - timestampSec));
            if (dist < bestDist) {
                bestDist = dist;
                anchorIdx = i;
            }
        }
    }
    if (anchorIdx === -1) return null;

    const selected: CaptionSentence[] = [pool[anchorIdx]!];
    let totalLen = selected[0]!.text.length;

    // If the anchor is right after a short question (e.g. Q&A video), prepend the question when it fits.
    let startIdx = anchorIdx;
    for (let lookback = 1; lookback <= 2 && anchorIdx - lookback >= 0; lookback++) {
        const cand = pool[anchorIdx - lookback]!;
        if (cand.startSec < timestampSec - 12) break;
        if (cand.text.endsWith('?')) {
            const prefix = pool.slice(anchorIdx - lookback, anchorIdx);
            const prefixText = prefix.map((s) => s.text).join(' ');
            if (prefixText.length + 1 + totalLen <= maxChars) {
                selected.unshift(...prefix);
                totalLen += prefixText.length + 1;
                startIdx = anchorIdx - lookback;
            }
            break;
        }
        // Only skip across a brief interjection (e.g. a username) when looking for the preceding question.
        if (cand.text.length > 32) break;
    }

    // Greedily append following COMPLETE sentences only while the whole sentence fits maxChars.
    for (let i = anchorIdx + 1; i < pool.length; i++) {
        const next = pool[i]!;
        if (!next.completeEnd && completeNearby.length > 0) break;
        if (totalLen + 1 + next.text.length > maxChars) break;
        selected.push(next);
        totalLen += 1 + next.text.length;
    }

    // If the excerpt is still very short (< 60 chars) and we didn't prepend a question, try 1 preceding complete sentence.
    if (totalLen < 60 && startIdx > 0) {
        const prev = pool[startIdx - 1]!;
        if (prev.completeStart && prev.startSec >= timestampSec - 12 && prev.text.length + 1 + totalLen <= maxChars) {
            selected.unshift(prev);
            totalLen += prev.text.length + 1;
        }
    }

    const combined = cleanWhitespace(selected.map((s) => s.text).join(' '));
    if (combined.length < 12) return null;
    if (combined.length <= maxChars) return combined;
    return truncateAtClauseOrWord(combined, maxChars);
}

function isAllowedYouTubeCaptionHost(hostname: string): boolean {
    const h = hostname.toLowerCase();
    return (
        h === 'youtube.com' ||
        h.endsWith('.youtube.com') ||
        h === 'googlevideo.com' ||
        h.endsWith('.googlevideo.com')
    );
}

export function extractXPostTarget(parsed: URL): { readonly user: string; readonly statusId: string; readonly canonicalUrl: string } | null {
    const host = parsed.hostname.toLowerCase().replace(/^(?:www\.|mobile\.)/, '');
    if (
        host !== 'x.com' &&
        host !== 'twitter.com' &&
        host !== 'fxtwitter.com' &&
        host !== 'vxtwitter.com' &&
        host !== 'fixupx.com' &&
        host !== 'fixvx.com'
    ) {
        return null;
    }
    const userMatch = /^\/([A-Za-z0-9_]{1,32})\/status(?:es)?\/([0-9]{1,24})(?:\/|$)/.exec(parsed.pathname);
    if (userMatch && userMatch[1] && userMatch[2]) {
        const user = userMatch[1];
        const statusId = userMatch[2];
        return {
            user,
            statusId,
            canonicalUrl: `https://x.com/${user}/status/${statusId}`,
        };
    }
    const webMatch = /^\/i\/(?:web\/)?status(?:es)?\/([0-9]{1,24})(?:\/|$)/.exec(parsed.pathname);
    if (webMatch && webMatch[1]) {
        const statusId = webMatch[1];
        return {
            user: 'i',
            statusId,
            canonicalUrl: `https://x.com/i/status/${statusId}`,
        };
    }
    return null;
}

function parseTagAttributes(rawAttrs: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(rawAttrs)) !== null) {
        const key = match[1]!.toLowerCase();
        const val = match[2] ?? match[3] ?? match[4] ?? '';
        attrs[key] = val;
    }
    return attrs;
}

function detectHtmlCharset(contentTypeHeader: string | undefined, bytes: Uint8Array): string {
    const ctMatch = /charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i.exec(contentTypeHeader ?? '');
    if (ctMatch && ctMatch[1]) {
        return normalizeCharset(ctMatch[1]);
    }
    // Peek ASCII head bytes for <meta charset=...>
    const asciiHead = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 4096))).toString('latin1');
    const metaCharset = /<meta\b[^>]*\bcharset\s*=\s*["']?([a-zA-Z0-9._-]+)/i.exec(asciiHead);
    if (metaCharset && metaCharset[1]) {
        return normalizeCharset(metaCharset[1]);
    }
    return 'utf-8';
}

function normalizeCharset(raw: string): string {
    const lower = raw.trim().toLowerCase();
    if (lower === 'utf8' || lower === 'utf-8') return 'utf-8';
    if (lower === 'iso-8859-1' || lower === 'latin1' || lower === 'latin-1' || lower === 'windows-1252' || lower === 'cp1252') {
        return 'windows-1252';
    }
    if (lower === 'iso-8859-15') return 'iso-8859-15';
    return 'utf-8';
}

export function decodeHtmlBytes(bytes: Uint8Array, contentTypeHeader?: string): string {
    const charset = detectHtmlCharset(contentTypeHeader, bytes);
    try {
        return new TextDecoder(charset, { fatal: false }).decode(bytes);
    } catch {
        return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
}

export interface ExtractedHtmlMeta {
    readonly title?: string;
    readonly description?: string;
    readonly siteName?: string;
    readonly author?: string;
}

export function extractHtmlMeta(html: string): ExtractedHtmlMeta {
    const headEndIdx = html.search(/<\/head\s*>/i);
    const slice = headEndIdx >= 0 ? html.slice(0, headEndIdx + 7) : html.slice(0, 128 * 1024);
    const cleaned = slice
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

    const metas = new Map<string, string>();
    const metaRe = /<meta\b([^>]*?)>/gi;
    let m: RegExpExecArray | null;
    while ((m = metaRe.exec(cleaned)) !== null) {
        const attrs = parseTagAttributes(m[1] ?? '');
        const content = attrs.content !== undefined ? cleanWhitespace(decodeHtmlEntities(attrs.content)) : '';
        if (!content) continue;
        const key = (attrs.property || attrs.name || attrs.itemprop || '').toLowerCase().trim();
        if (key && !metas.has(key)) {
            metas.set(key, content);
        }
    }

    let docTitle: string | undefined;
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(cleaned);
    if (titleMatch && titleMatch[1]) {
        const parsed = cleanWhitespace(decodeHtmlEntities(titleMatch[1]));
        if (parsed) docTitle = parsed;
    }

    const title = metas.get('og:title') || metas.get('twitter:title') || docTitle;
    const description = metas.get('og:description') || metas.get('twitter:description') || metas.get('description');
    const siteName = metas.get('og:site_name') || metas.get('application-name');
    const author = metas.get('author') || metas.get('article:author');

    return {
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(siteName ? { siteName } : {}),
        ...(author && !/^https?:\/\//i.test(author) ? { author } : {}),
    };
}

function isBoilerplateTitle(title: string): boolean {
    const lower = cleanWhitespace(title).toLowerCase();
    if (!lower || lower.length < 2) return true;
    return BOILERPLATE_TITLES.has(lower);
}

function normalizeForComparison(s: string): string {
    return cleanWhitespace(s)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function isUsefulDescription(description: string | undefined, title: string): description is string {
    if (!description) return false;
    const clean = cleanWhitespace(description);
    if (clean.length < 15) return false;
    for (const pat of BOILERPLATE_DESC_PATTERNS) {
        if (pat.test(clean)) return false;
    }
    const normDesc = normalizeForComparison(clean);
    const normTitle = normalizeForComparison(title);
    if (!normDesc || normDesc === normTitle) return false;
    if (normTitle.length >= 12 && normDesc.startsWith(normTitle) && normDesc.length - normTitle.length < 15) {
        return false;
    }
    if (normDesc.length >= 12 && normTitle.includes(normDesc)) {
        return false;
    }
    // Drop descriptions where almost every meaningful word is already in the title (e.g. GitHub repos)
    const titleWords = new Set(normTitle.split(' ').filter((w) => w.length >= 3));
    const descWords = normDesc.split(' ').filter((w) => w.length >= 3);
    if (descWords.length >= 3) {
        const novelWords = descWords.filter((w) => !titleWords.has(w));
        if (novelWords.length <= 1 || novelWords.length / descWords.length < 0.25) {
            return false;
        }
    }
    return true;
}

function cleanSiteName(rawSiteName: string | undefined, url: URL): string {
    const hostFallback = url.hostname.toLowerCase().replace(/^(?:www\.|m\.|mobile\.)/, '');
    if (!rawSiteName) return hostFallback;
    const clean = cleanWhitespace(rawSiteName);
    if (!clean || clean.length > 42 || /^https?:\/\//i.test(clean)) {
        return hostFallback;
    }
    return clean;
}

export function formatLinkPreviewText(preview: {
    readonly kind: 'youtube' | 'x' | 'web';
    readonly title: string;
    readonly author?: string;
    readonly siteName?: string;
    readonly description?: string;
    readonly timestampSec?: number;
}): string {
    const safeTitle = sanitizeBoldTitle(truncateText(preview.title, 140));
    if (preview.kind === 'youtube') {
        const metaParts = ['YouTube'];
        if (preview.author) metaParts.push(cleanWhitespace(preview.author));
        if (preview.timestampSec !== undefined && preview.timestampSec > 0) {
            metaParts.push(`ab ${formatTimestampHms(preview.timestampSec)}`);
        }
        const header = `*${safeTitle}* (${metaParts.join(' · ')})`;
        if (preview.description) {
            return `${header}\n${truncateText(preview.description, 240)}`;
        }
        return header;
    }
    if (preview.kind === 'x') {
        const header = `*${safeTitle}* auf X`;
        if (preview.description) {
            return `${header}:\n${truncateText(preview.description, 180)}`;
        }
        return header;
    }
    const site = preview.siteName ? cleanWhitespace(preview.siteName) : '';
    const lowerTitle = safeTitle.toLowerCase();
    const lowerSite = site.toLowerCase();
    const titleAlreadyMentionsSite =
        lowerSite.length > 0 && (lowerTitle.endsWith(lowerSite) || lowerTitle.startsWith(lowerSite));
    const header = site && !titleAlreadyMentionsSite ? `*${safeTitle}* (${site})` : `*${safeTitle}*`;
    if (preview.description) {
        return `${header}\n${truncateText(preview.description, 160)}`;
    }
    return header;
}

function extractTweetTextFromOembedHtml(html: string): string {
    const pMatch = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(html);
    if (!pMatch || !pMatch[1]) return '';
    // Replace <br> with space, drop anchor tags pointing to pic.twitter.com / pic.x.com / t.co media links
    let inner = pMatch[1]
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, (_full, linkText: string) => {
            const plain = cleanWhitespace(decodeHtmlEntities(linkText.replace(/<[^>]+>/g, '')));
            if (/^(?:pic\.twitter\.com|pic\.x\.com|https?:\/\/t\.co)\//i.test(plain)) {
                return '';
            }
            return plain;
        })
        .replace(/<[^>]+>/g, ' ');
    inner = cleanWhitespace(decodeHtmlEntities(inner));
    return inner;
}

async function defaultResolveAddresses(hostname: string): Promise<readonly ResolvedAddress[]> {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    return records
        .filter((r) => r.family === 4 || r.family === 6)
        .map((r) => ({ address: r.address, family: r.family as 4 | 6 }));
}

async function readBoundedResponseBody(
    res: Response,
    maxBytes: number,
    stopAtEndHead: boolean,
): Promise<Uint8Array> {
    if (!res.body) return new Uint8Array(0);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let tailSnippet = '';

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done || !value) break;
            const remaining = maxBytes - total;
            if (remaining <= 0) {
                await reader.cancel().catch(() => undefined);
                break;
            }
            const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
            chunks.push(slice);
            total += slice.byteLength;

            if (stopAtEndHead) {
                // Fast ASCII check for </head> without decoding the whole buffer
                const piece = Buffer.from(slice).toString('latin1');
                const window = tailSnippet + piece;
                if (/<\/head\s*>/i.test(window)) {
                    await reader.cancel().catch(() => undefined);
                    break;
                }
                tailSnippet = piece.slice(-16);
            }
            if (total >= maxBytes) {
                await reader.cancel().catch(() => undefined);
                break;
            }
        }
    } finally {
        reader.releaseLock();
    }

    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
    }
    return out;
}

function createPinnedLookup(pinned: readonly ResolvedAddress[]) {
    return (
        _hostname: string,
        options: { readonly all?: boolean; readonly family?: number } | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void),
        maybeCallback?: (
            err: NodeJS.ErrnoException | null,
            address: string | readonly ResolvedAddress[],
            family?: number,
        ) => void,
    ): void => {
        const cb = typeof options === 'function' ? options : maybeCallback;
        const opts = typeof options === 'function' ? {} : options;
        if (!cb) return;
        const requestedFamily = opts.family;
        const filtered =
            requestedFamily === 4 || requestedFamily === 6
                ? pinned.filter((a) => a.family === requestedFamily)
                : pinned;
        const list = filtered.length > 0 ? filtered : pinned;
        if (list.length === 0) {
            cb(Object.assign(new Error('No validated addresses available'), { code: 'ENOTFOUND' }), '', 0);
            return;
        }
        if (opts.all) {
            (cb as unknown as (err: NodeJS.ErrnoException | null, addresses: readonly ResolvedAddress[]) => void)(
                null,
                list,
            );
            return;
        }
        (cb as unknown as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
            null,
            list[0]!.address,
            list[0]!.family,
        );
    };
}

interface CacheEntry {
    readonly fetchedAtMs: number;
    readonly expiresAtMs: number;
    readonly result: LinkPreviewResult;
}

interface YouTubeVideoCacheEntry {
    readonly fetchedAtMs: number;
    readonly expiresAtMs: number;
    readonly chapters: readonly YouTubeChapter[];
    readonly captionXml: string | null;
}

interface YouTubeCaptionTrack {
    readonly baseUrl?: unknown;
    readonly languageCode?: unknown;
    readonly kind?: unknown;
}

function selectPreferredCaptionTrack(tracks: readonly YouTubeCaptionTrack[]): string | null {
    const valid = tracks.filter(
        (t): t is { readonly baseUrl: string; readonly languageCode: string; readonly kind: string } =>
            typeof t.baseUrl === 'string' && t.baseUrl.startsWith('https://'),
    );
    if (valid.length === 0) return null;

    const langOf = (t: { readonly languageCode: unknown }): string =>
        typeof t.languageCode === 'string' ? t.languageCode.toLowerCase() : '';
    const isAsr = (t: { readonly kind: unknown }): boolean =>
        typeof t.kind === 'string' && t.kind.toLowerCase() === 'asr';

    // Prefer manual captions in de/en, then any manual, then ASR in de/en, then first available.
    const pick =
        valid.find((t) => !isAsr(t) && langOf(t).startsWith('de')) ??
        valid.find((t) => !isAsr(t) && langOf(t).startsWith('en')) ??
        valid.find((t) => !isAsr(t)) ??
        valid.find((t) => langOf(t).startsWith('de')) ??
        valid.find((t) => langOf(t).startsWith('en')) ??
        valid[0];
    return pick?.baseUrl ?? null;
}

export class LinkPreviewService {
    private readonly _timeoutMs: number;
    private readonly _youtubeContextTimeoutMs: number;
    private readonly _maxBodyBytes: number;
    private readonly _maxRedirects: number;
    private readonly _cacheTtlMs: number;
    private readonly _maxCacheEntries: number;
    private readonly _maxConcurrent: number;
    private readonly _resolveAddresses: AddressResolver;
    private readonly _customFetch?: SafeFetchFn;
    private readonly _now: () => number;
    private readonly _cache = new Map<string, CacheEntry>();
    private readonly _inFlight = new Map<string, Promise<LinkPreviewResult | null>>();
    private readonly _youtubeVideoCache = new Map<string, YouTubeVideoCacheEntry>();
    private readonly _youtubeInFlight = new Map<string, Promise<YouTubeVideoCacheEntry | null>>();
    private _youtubeConsecutiveFailures = 0;
    private _youtubeCircuitOpenUntilMs = 0;
    private _activeRequests = 0;

    public constructor(options: LinkPreviewServiceOptions = {}) {
        this._timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this._youtubeContextTimeoutMs = options.youtubeContextTimeoutMs ?? DEFAULT_YOUTUBE_CONTEXT_TIMEOUT_MS;
        this._maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
        this._maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
        this._cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
        this._maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
        this._maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
        this._resolveAddresses = options.resolveAddresses ?? defaultResolveAddresses;
        this._customFetch = options.customFetch;
        this._now = options.now ?? (() => performance.now());
    }

    public async fetchPreview(rawUrl: string): Promise<LinkPreviewResult | null> {
        const targetUrl = validatePreviewTargetUrl(rawUrl);
        if (!targetUrl) {
            return null;
        }

        const cacheKey = targetUrl.href;
        const now = this._now();
        const cached = this._cache.get(cacheKey);
        if (cached && cached.expiresAtMs > now) {
            // Refresh LRU recency on hit
            this._cache.delete(cacheKey);
            this._cache.set(cacheKey, cached);
            return cached.result;
        }
        if (cached) {
            this._cache.delete(cacheKey);
        }

        const existing = this._inFlight.get(cacheKey);
        if (existing) {
            return existing;
        }

        if (this._activeRequests >= this._maxConcurrent) {
            return null;
        }

        const fetchStartedAt = this._now();
        const promise = this._runPreview(targetUrl)
            .catch(() => null)
            .then((result) => {
                // Only cache validated positive previews; never cache errors or empty misses.
                if (result) {
                    this._setCache(cacheKey, result, fetchStartedAt);
                }
                return result;
            })
            .finally(() => {
                this._inFlight.delete(cacheKey);
                this._activeRequests = Math.max(0, this._activeRequests - 1);
            });

        this._activeRequests++;
        this._inFlight.set(cacheKey, promise);
        return promise;
    }

    private _setCache(key: string, result: LinkPreviewResult, fetchedAtMs: number): void {
        const prev = this._cache.get(key);
        // Strict writer fencing: never let a slower older fetch overwrite a fresher entry.
        if (prev && prev.fetchedAtMs > fetchedAtMs) {
            return;
        }
        if (this._cache.has(key)) {
            this._cache.delete(key);
        } else if (this._cache.size >= this._maxCacheEntries) {
            const oldestKey = this._cache.keys().next().value;
            if (oldestKey !== undefined) {
                this._cache.delete(oldestKey);
            }
        }
        this._cache.set(key, {
            fetchedAtMs,
            expiresAtMs: this._now() + this._cacheTtlMs,
            result,
        });
    }

    private async _runPreview(targetUrl: URL): Promise<LinkPreviewResult | null> {
        const signal = AbortSignal.timeout(this._timeoutMs);

        // 1. YouTube video oEmbed (+ fast deterministic timestamp context when t=/start= is set)
        const ytTarget = extractYouTubeTarget(targetUrl);
        if (ytTarget) {
            const yt = await this._fetchYouTubePreview(targetUrl.href, ytTarget, signal);
            if (yt) return yt;
        }

        // 2. X / Twitter status oEmbed + fxtwitter fallback
        const xTarget = extractXPostTarget(targetUrl);
        if (xTarget) {
            const xPrev = await this._fetchXPreview(targetUrl.href, xTarget, signal);
            if (xPrev) return xPrev;
        }

        // 3. Generic web page OpenGraph / <title> / meta description
        return this._fetchGenericWebPreview(targetUrl, signal);
    }

    private async _fetchYouTubePreview(
        originalUrl: string,
        target: YouTubeTarget,
        signal: AbortSignal,
    ): Promise<LinkPreviewResult | null> {
        const endpoint = new URL(
            `https://www.youtube.com/oembed?url=${encodeURIComponent(target.canonicalWatchUrl)}&format=json`,
        );

        const oembedPromise = this._safeFetchWithRedirects(endpoint, {
            accept: 'application/json',
            maxBytes: 32 * 1024,
            signal,
        });

        // Only query InnerTube/captions when a positive timestamp is explicitly linked.
        const contextPromise =
            target.timestampSec !== undefined
                ? this._fetchYouTubeTimestampContext(target.videoId, target.timestampSec, signal).catch(() => null)
                : Promise.resolve(null);

        const [res, timestampContext] = await Promise.all([oembedPromise, contextPromise]);
        if (!res || res.status !== 200) return null;

        let data: { title?: unknown; author_name?: unknown };
        try {
            data = JSON.parse(new TextDecoder('utf-8').decode(res.body)) as {
                title?: unknown;
                author_name?: unknown;
            };
        } catch {
            return null;
        }
        const title = typeof data.title === 'string' ? cleanWhitespace(data.title) : '';
        if (!title || isBoilerplateTitle(title)) return null;
        const author = typeof data.author_name === 'string' ? cleanWhitespace(data.author_name) : undefined;

        const base = {
            url: originalUrl,
            canonicalUrl: target.canonicalWatchUrl,
            kind: 'youtube' as const,
            title: truncateText(title, 140),
            ...(author ? { author: truncateText(author, 80) } : {}),
            siteName: 'YouTube',
            ...(target.timestampSec !== undefined ? { timestampSec: target.timestampSec } : {}),
            ...(timestampContext ? { description: timestampContext } : {}),
        };
        return {
            ...base,
            formattedText: formatLinkPreviewText(base),
        };
    }

    private _setYouTubeVideoCache(videoId: string, entry: YouTubeVideoCacheEntry): void {
        const prev = this._youtubeVideoCache.get(videoId);
        // Strict writer fencing: never let an older fetch overwrite a fresher entry.
        if (prev && prev.fetchedAtMs > entry.fetchedAtMs) {
            return;
        }
        if (this._youtubeVideoCache.size >= YOUTUBE_CACHE_MAX_ENTRIES && !this._youtubeVideoCache.has(videoId)) {
            const oldestKey = this._youtubeVideoCache.keys().next().value;
            if (oldestKey !== undefined) {
                this._youtubeVideoCache.delete(oldestKey);
            }
        }
        this._youtubeVideoCache.set(videoId, entry);
    }

    private async _fetchYouTubeTimestampContext(
        videoId: string,
        timestampSec: number,
        outerSignal: AbortSignal,
    ): Promise<string | null> {
        const entry = await this._getYouTubeVideoContext(videoId, outerSignal);
        if (!entry) return null;

        const chapter = findChapterAtTimestamp(entry.chapters, timestampSec);
        if (chapter) {
            return `Kapitel: ${chapter.title}`;
        }
        if (entry.captionXml) {
            const excerpt = extractTimedTextExcerpt(entry.captionXml, timestampSec, 220);
            if (excerpt) {
                return `„${excerpt}“`;
            }
        }
        return null;
    }

    private async _getYouTubeVideoContext(
        videoId: string,
        outerSignal: AbortSignal,
    ): Promise<YouTubeVideoCacheEntry | null> {
        const now = performance.now();
        const cached = this._youtubeVideoCache.get(videoId);
        if (cached && cached.expiresAtMs > now) {
            return cached;
        }
        if (cached) {
            this._youtubeVideoCache.delete(videoId);
        }

        // Circuit breaker: fail fast locally while open so slow/blocked InnerTube never stalls previews.
        if (now < this._youtubeCircuitOpenUntilMs) {
            return null;
        }

        const existing = this._youtubeInFlight.get(videoId);
        if (existing) {
            return existing;
        }

        const budgetMs = Math.max(100, Math.min(this._youtubeContextTimeoutMs, this._timeoutMs));
        const subSignal = AbortSignal.any([outerSignal, AbortSignal.timeout(budgetMs)]);
        const fetchStartedAt = performance.now();

        const promise = this._fetchYouTubeInnerTubeData(videoId, fetchStartedAt, subSignal)
            .catch(() => null)
            .then((result) => {
                const doneAt = performance.now();
                if (result) {
                    this._youtubeConsecutiveFailures = 0;
                    this._youtubeCircuitOpenUntilMs = 0;
                    this._setYouTubeVideoCache(videoId, result);
                } else {
                    this._youtubeConsecutiveFailures++;
                    if (this._youtubeConsecutiveFailures >= YOUTUBE_CIRCUIT_FAILURE_THRESHOLD) {
                        this._youtubeCircuitOpenUntilMs = doneAt + YOUTUBE_CIRCUIT_COOLDOWN_MS;
                    }
                }
                return result;
            })
            .finally(() => {
                this._youtubeInFlight.delete(videoId);
            });

        this._youtubeInFlight.set(videoId, promise);
        return promise;
    }

    private async _fetchYouTubeInnerTubeData(
        videoId: string,
        fetchStartedAt: number,
        signal: AbortSignal,
    ): Promise<YouTubeVideoCacheEntry | null> {
        const playerUrl = new URL('https://www.youtube.com/youtubei/v1/player?prettyPrint=false');
        const payload = JSON.stringify({
            videoId,
            context: {
                client: {
                    clientName: 'ANDROID',
                    clientVersion: YOUTUBE_INNERTUBE_CLIENT_VERSION,
                    hl: 'de',
                    gl: 'DE',
                },
            },
        });

        const playerRes = await this._safeFetchWithRedirects(playerUrl, {
            method: 'POST',
            accept: 'application/json',
            contentType: 'application/json',
            userAgent: YOUTUBE_INNERTUBE_USER_AGENT,
            body: payload,
            maxBytes: YOUTUBE_PLAYER_MAX_BYTES,
            signal,
        });
        if (!playerRes || playerRes.status !== 200 || playerRes.body.byteLength === 0) {
            return null;
        }

        let playerData: {
            videoDetails?: { shortDescription?: unknown };
            captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: unknown } };
        };
        try {
            playerData = JSON.parse(new TextDecoder('utf-8').decode(playerRes.body)) as typeof playerData;
        } catch {
            return null;
        }

        const shortDescription =
            typeof playerData.videoDetails?.shortDescription === 'string'
                ? playerData.videoDetails.shortDescription
                : '';
        const chapters = parseYouTubeChapters(shortDescription);

        // If structured chapters exist, avoid the second round trip for captions.
        if (chapters.length > 0) {
            return {
                fetchedAtMs: fetchStartedAt,
                expiresAtMs: performance.now() + this._cacheTtlMs,
                chapters,
                captionXml: null,
            };
        }

        const rawTracks = playerData.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        const trackUrlStr = Array.isArray(rawTracks)
            ? selectPreferredCaptionTrack(rawTracks as readonly YouTubeCaptionTrack[])
            : null;
        if (!trackUrlStr) {
            return {
                fetchedAtMs: fetchStartedAt,
                expiresAtMs: performance.now() + Math.min(this._cacheTtlMs, 60_000),
                chapters: [],
                captionXml: null,
            };
        }

        let trackUrl: URL;
        try {
            trackUrl = new URL(trackUrlStr);
        } catch {
            return null;
        }
        if (trackUrl.protocol !== 'https:' || !isAllowedYouTubeCaptionHost(trackUrl.hostname)) {
            return null;
        }

        const capRes = await this._safeFetchWithRedirects(trackUrl, {
            accept: 'application/xml,text/xml,*/*;q=0.1',
            userAgent: YOUTUBE_INNERTUBE_USER_AGENT,
            maxBytes: YOUTUBE_CAPTIONS_MAX_BYTES,
            signal,
        });
        if (!capRes || capRes.status !== 200 || capRes.body.byteLength === 0) {
            return {
                fetchedAtMs: fetchStartedAt,
                expiresAtMs: performance.now() + Math.min(this._cacheTtlMs, 60_000),
                chapters: [],
                captionXml: null,
            };
        }

        const captionXml = new TextDecoder('utf-8').decode(capRes.body);
        return {
            fetchedAtMs: fetchStartedAt,
            expiresAtMs: performance.now() + this._cacheTtlMs,
            chapters: [],
            captionXml,
        };
    }

    private async _fetchXPreview(
        originalUrl: string,
        target: { readonly user: string; readonly statusId: string; readonly canonicalUrl: string },
        signal: AbortSignal,
    ): Promise<LinkPreviewResult | null> {
        // Primary: official X publish.twitter.com/oembed
        const oembedUrl = new URL(
            `https://publish.twitter.com/oembed?url=${encodeURIComponent(target.canonicalUrl)}&omit_script=true`,
        );
        const oembedRes = await this._safeFetchWithRedirects(oembedUrl, {
            accept: 'application/json',
            maxBytes: 48 * 1024,
            signal,
        });
        if (oembedRes && oembedRes.status === 200) {
            try {
                const data = JSON.parse(new TextDecoder('utf-8').decode(oembedRes.body)) as {
                    author_name?: unknown;
                    author_url?: unknown;
                    html?: unknown;
                };
                const authorName = typeof data.author_name === 'string' ? cleanWhitespace(data.author_name) : '';
                let handle = target.user !== 'i' ? target.user : '';
                if (typeof data.author_url === 'string') {
                    const hm = /\/([A-Za-z0-9_]{1,32})\/?$/.exec(data.author_url);
                    if (hm && hm[1]) handle = hm[1];
                }
                const tweetText = typeof data.html === 'string' ? extractTweetTextFromOembedHtml(data.html) : '';
                const title =
                    authorName && handle && authorName.toLowerCase() !== handle.toLowerCase()
                        ? `${authorName} (@${handle})`
                        : handle
                          ? `@${handle}`
                          : authorName;

                if (title) {
                    const base = {
                        url: originalUrl,
                        canonicalUrl: target.canonicalUrl,
                        kind: 'x' as const,
                        title: truncateText(title, 90),
                        ...(handle ? { author: `@${handle}` } : {}),
                        siteName: 'X',
                        ...(tweetText ? { description: truncateText(tweetText, 180) } : {}),
                    };
                    return {
                        ...base,
                        formattedText: formatLinkPreviewText(base),
                    };
                }
            } catch {
                // Fall through to fxtwitter
            }
        }

        // Fallback: api.fxtwitter.com (covers X Articles / edge cases where oEmbed fails)
        const fxUrl = new URL(`https://api.fxtwitter.com/${encodeURIComponent(target.user)}/status/${target.statusId}`);
        const fxRes = await this._safeFetchWithRedirects(fxUrl, {
            accept: 'application/json',
            maxBytes: 64 * 1024,
            signal,
        });
        if (!fxRes || fxRes.status !== 200) return null;

        try {
            const data = JSON.parse(new TextDecoder('utf-8').decode(fxRes.body)) as {
                tweet?: {
                    text?: unknown;
                    author?: { name?: unknown; screen_name?: unknown };
                    article?: { title?: unknown };
                };
            };
            const tweet = data.tweet;
            if (!tweet) return null;
            const authorName = typeof tweet.author?.name === 'string' ? cleanWhitespace(tweet.author.name) : '';
            const handle =
                typeof tweet.author?.screen_name === 'string'
                    ? cleanWhitespace(tweet.author.screen_name)
                    : target.user !== 'i'
                      ? target.user
                      : '';
            const rawText =
                typeof tweet.article?.title === 'string' && tweet.article.title.trim().length > 0
                    ? cleanWhitespace(tweet.article.title)
                    : typeof tweet.text === 'string'
                      ? cleanWhitespace(tweet.text)
                      : '';
            const title =
                authorName && handle && authorName.toLowerCase() !== handle.toLowerCase()
                    ? `${authorName} (@${handle})`
                    : handle
                      ? `@${handle}`
                      : authorName;
            if (!title) return null;

            const base = {
                url: originalUrl,
                canonicalUrl: target.canonicalUrl,
                kind: 'x' as const,
                title: truncateText(title, 90),
                ...(handle ? { author: `@${handle}` } : {}),
                siteName: 'X',
                ...(rawText ? { description: truncateText(rawText, 180) } : {}),
            };
            return {
                ...base,
                formattedText: formatLinkPreviewText(base),
            };
        } catch {
            return null;
        }
    }

    private async _fetchGenericWebPreview(
        targetUrl: URL,
        signal: AbortSignal,
    ): Promise<LinkPreviewResult | null> {
        const res = await this._safeFetchWithRedirects(targetUrl, {
            accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
            maxBytes: this._maxBodyBytes,
            signal,
            stopAtEndHead: true,
        });
        if (!res || res.status < 200 || res.status >= 300) return null;

        const ct = (res.headers['content-type'] ?? '').toLowerCase();
        if (ct && !ct.includes('text/html') && !ct.includes('application/xhtml+xml')) {
            return null;
        }

        const html = decodeHtmlBytes(res.body, res.headers['content-type']);
        const meta = extractHtmlMeta(html);
        if (!meta.title || isBoilerplateTitle(meta.title)) {
            return null;
        }

        const finalUrl = res.finalUrl;
        const title = truncateText(meta.title, 140);
        const siteName = cleanSiteName(meta.siteName, finalUrl);
        const description = isUsefulDescription(meta.description, title)
            ? truncateText(meta.description, 160)
            : undefined;

        const base = {
            url: targetUrl.href,
            ...(finalUrl.href !== targetUrl.href ? { canonicalUrl: finalUrl.href } : {}),
            kind: 'web' as const,
            title,
            ...(meta.author ? { author: truncateText(meta.author, 80) } : {}),
            siteName,
            ...(description ? { description } : {}),
        };
        return {
            ...base,
            formattedText: formatLinkPreviewText(base),
        };
    }

    private async _safeFetchWithRedirects(
        initialUrl: URL,
        options: {
            readonly method?: 'GET' | 'POST';
            readonly accept: string;
            readonly contentType?: string;
            readonly userAgent?: string;
            readonly body?: string;
            readonly maxBytes: number;
            readonly signal: AbortSignal;
            readonly stopAtEndHead?: boolean;
        },
    ): Promise<(LinkPreviewHttpResponse & { readonly finalUrl: URL }) | null> {
        let currentUrl = initialUrl;
        const method = options.method ?? 'GET';

        for (let hop = 0; hop <= this._maxRedirects; hop++) {
            const validated = validatePreviewTargetUrl(currentUrl.href);
            if (!validated) return null;
            currentUrl = validated;

            const headers: Record<string, string> = {
                'user-agent': options.userAgent ?? PREVIEW_USER_AGENT,
                accept: options.accept,
                'accept-language': 'de-DE,de;q=0.9,en;q=0.8',
                ...(options.contentType ? { 'content-type': options.contentType } : {}),
            };

            let resp: LinkPreviewHttpResponse;
            if (this._customFetch) {
                // Still run DNS/IP validation unless hostname is already checked by resolver
                const resolved = await this._validateAndResolve(currentUrl);
                if (!resolved) return null;
                resp = await this._customFetch(currentUrl, {
                    method,
                    headers,
                    ...(options.body !== undefined ? { body: options.body } : {}),
                    maxBytes: options.maxBytes,
                    signal: options.signal,
                    stopAtEndHead: options.stopAtEndHead,
                });
            } else {
                const resolved = await this._validateAndResolve(currentUrl);
                if (!resolved) return null;
                resp = await this._pinnedUndiciFetch(currentUrl, resolved, {
                    method,
                    headers,
                    ...(options.body !== undefined ? { body: options.body } : {}),
                    maxBytes: options.maxBytes,
                    signal: options.signal,
                    stopAtEndHead: Boolean(options.stopAtEndHead),
                });
            }

            if (resp.status >= 300 && resp.status < 400 && resp.headers.location) {
                if (method !== 'GET' || hop >= this._maxRedirects) return null;
                try {
                    currentUrl = new URL(resp.headers.location, currentUrl);
                } catch {
                    return null;
                }
                continue;
            }

            return { ...resp, finalUrl: currentUrl };
        }

        return null;
    }

    private async _validateAndResolve(url: URL): Promise<readonly ResolvedAddress[] | null> {
        const host = url.hostname.replace(/^\[|\]$/g, '');
        const ipFamily = net.isIP(host);
        if (ipFamily === 4 || ipFamily === 6) {
            if (isBlockedIpAddress(host)) return null;
            return [{ address: host, family: ipFamily }];
        }
        if (isBlockedHostname(host)) return null;

        let addresses: readonly ResolvedAddress[];
        try {
            addresses = await this._resolveAddresses(host);
        } catch {
            return null;
        }
        if (addresses.length === 0) return null;
        // Fail closed: EVERY resolved IP must be a public routable IP
        for (const entry of addresses) {
            if (isBlockedIpAddress(entry.address)) {
                return null;
            }
        }
        return addresses;
    }

    private async _pinnedUndiciFetch(
        url: URL,
        pinnedAddresses: readonly ResolvedAddress[],
        options: {
            readonly method: 'GET' | 'POST';
            readonly headers: Record<string, string>;
            readonly body?: string;
            readonly maxBytes: number;
            readonly signal: AbortSignal;
            readonly stopAtEndHead: boolean;
        },
    ): Promise<LinkPreviewHttpResponse> {
        const agent = new Agent({
            connections: 2,
            connectTimeout: this._timeoutMs,
            headersTimeout: this._timeoutMs,
            bodyTimeout: this._timeoutMs,
            connect: {
                rejectUnauthorized: true,
                lookup: createPinnedLookup(pinnedAddresses) as never,
            },
        });

        try {
            const res = await undiciFetch(url, {
                method: options.method,
                headers: options.headers,
                ...(options.body !== undefined ? { body: options.body } : {}),
                redirect: 'manual',
                signal: options.signal,
                dispatcher: agent as unknown as Dispatcher,
            });

            const normalizedHeaders: Record<string, string> = {};
            res.headers.forEach((value, key) => {
                normalizedHeaders[key.toLowerCase()] = value;
            });

            // Don't waste time downloading body on redirects or non-HTML when expecting HTML
            if (res.status >= 300 && res.status < 400) {
                await res.body?.cancel().catch(() => undefined);
                return { status: res.status, headers: normalizedHeaders, body: new Uint8Array(0) };
            }
            if (options.stopAtEndHead) {
                const ct = (normalizedHeaders['content-type'] ?? '').toLowerCase();
                if (ct && !ct.includes('text/html') && !ct.includes('application/xhtml+xml')) {
                    await res.body?.cancel().catch(() => undefined);
                    return { status: res.status, headers: normalizedHeaders, body: new Uint8Array(0) };
                }
            }

            const body = await readBoundedResponseBody(
                res as unknown as Response,
                options.maxBytes,
                options.stopAtEndHead,
            );
            return {
                status: res.status,
                headers: normalizedHeaders,
                body,
            };
        } finally {
            await agent.close().catch(() => undefined);
        }
    }
}
