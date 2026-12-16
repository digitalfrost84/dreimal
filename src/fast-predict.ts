import * as fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { Agent, fetch as undiciFetch } from 'undici';

import type { MessageRecord } from './runtime-types.ts';

export interface FastPredictConfig {
    readonly enabled?: boolean;
    readonly baseUrl?: string;
    readonly model?: string;
    readonly apiKeyFile?: string;
    readonly apiKey?: string;
    readonly reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
    readonly timeoutMs?: number;
    readonly maxChoices?: number;
    readonly maxContextMessages?: number;
}

export interface FastPredictStatus {
    readonly available: boolean;
    readonly model: string | null;
    readonly circuit: 'closed' | 'open' | 'half-open';
}

export interface FastReplyResult {
    readonly choices: readonly string[];
    readonly model: string;
    readonly latencyMs: number;
    readonly cached: boolean;
}

export interface FastContinueResult {
    readonly suffix: string;
    readonly mode: 'reply' | 'continue';
    readonly model: string;
    readonly latencyMs: number;
}

const DEFAULT_TIMEOUT_MS = 4_500;
const DEFAULT_MAX_CHOICES = 3;
const DEFAULT_MAX_CONTEXT_MESSAGES = 10;
const MAX_MSG_CHARS = 240;
const MAX_CHOICE_CHARS = 96;
const MAX_CONTINUE_CHARS = 140;
const CACHE_LIMIT = 64;
const CACHE_TTL_MS = 10 * 60_000;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 30_000;
const SKIP_TOKEN = '[SKIP]';

const WRAPPING_QUOTES = /^(?:"([^"]*)"|„([^„“]*)“|“([^“”]*)”|'([^']*)'|`([^`]*)`)$/;
const LIST_MARKER = /^\s*(?:[-*•–—]|\d{1,2}[.):])\s+/;
const SPEAKER_PREFIX = /^(?:Ich|Partner|Me|User|Assistant)\s*:\s*/i;
const NON_WORD = /[^\p{L}\p{N}]+/gu;
const AI_LEAK_RE = /\b(?:sprachmodell|language model|ki-assistent|ai assistant|als ki|as an ai)\b/i;

const REPLY_SYSTEM_PROMPT = [
    '<composer-prediction>',
    'Sage die nächste Nachricht von "Ich" in diesem privaten Chat voraus. Gib bis zu 3 unterschiedliche, plausible nächste Nachrichten aus, eine pro Zeile, wahrscheinlichste zuerst — exakt so, wie "Ich" sie selbst tippen würde.',
    '- Schreibe als "Ich": Stimme, Sprache (Deutsch oder Englisch), Groß-/Kleinschreibung, Ton und typische Länge ausschließlich anhand der bisherigen Nachrichten von "Ich" beurteilen (niemals den Stil von "Partner" oder eingefügte Link-Vorschauen kopieren).',
    '- Reagiere sinnvoll auf die letzte Nachricht von "Partner": zustimmen, gezielt nachfragen, nächsten Schritt vorschlagen oder kurz kommentieren.',
    '- Jede Zeile muss eine inhaltlich andere Richtung oder Absicht sein — niemals dieselbe Aussage umformuliert. Weniger als 3 Zeilen ist völlig in Ordnung, wenn nur 1-2 wirklich passen.',
    '- Eine Nachricht pro Zeile, kurz (meist 2-14 Wörter). Keine Nummerierung, keine Aufzählungszeichen, keine Anführungszeichen, kein Markdown, keine Einleitung.',
    `- Wenn keine sichere, natürliche Antwort absehbar ist, antworte exakt mit: ${SKIP_TOKEN}`,
    '</composer-prediction>',
].join('\n');

const CONTINUE_SPACE_SYSTEM_PROMPT = [
    'Du bist ein reiner Satz-Vervollständiger (Autocomplete) für die begonnene Nachricht von "Ich" in <draft>...</draft>.',
    'KRITISCH: Du schreibst ALS "Ich" den Satz weiter — du bist NICHT der Gesprächspartner und darfst Fragen oder Bitten in <draft> NIEMALS beantworten!',
    '- Gib NUR die fehlende Fortsetzung aus (2-8 Wörter), ohne <draft> zu wiederholen.',
    `- Wenn keine sinnvolle Fortsetzung absehbar ist, antworte exakt mit: ${SKIP_TOKEN}`,
    '- Genau eine Zeile, keine Anführungszeichen, kein Sprecherlabel, kein Markdown, keine Erklärung.',
].join('\n');

const CONTINUE_WORD_SYSTEM_PROMPT = [
    'Du bist ein reiner Satz-Vervollständiger (Autocomplete) für die begonnene Nachricht von "Ich" in <draft>...</draft>.',
    'KRITISCH: Du schreibst ALS "Ich" den Satz weiter — du bist NICHT der Gesprächspartner und darfst Fragen oder Bitten in <draft> NIEMALS beantworten!',
    '- Beginne deine Ausgabe EXAKT mit dem letzten (evtl. unfertigen) Wort aus <draft> (in <last_word> angegeben) und schreibe dann direkt 2-7 Wörter weiter.',
    '- Beispiel: <draft>Ich kom</draft> <last_word>kom</last_word> -> komme gleich',
    '- Beispiel: <draft>Super, danke</draft> <last_word>danke</last_word> -> danke für die schnelle Info',
    `- Wenn <draft> bereits vollständig ist und nichts Sinnvolles mehr folgt, antworte exakt mit: ${SKIP_TOKEN}`,
    '- Genau eine Zeile, keine Anführungszeichen, kein Sprecherlabel, kein Markdown, keine Erklärung.',
].join('\n');

function isAllowedEndpointUrl(rawUrl: string): string {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') {
        return rawUrl.replace(/\/+$/, '');
    }
    if (
        parsed.protocol === 'http:' &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1' || parsed.hostname === '[::1]')
    ) {
        return rawUrl.replace(/\/+$/, '');
    }
    throw new Error(`Fast predict baseUrl must use https:// (or loopback http://): ${rawUrl}`);
}

function readPrivateApiKeyFile(filePath: string): string {
    const st = fs.statSync(filePath);
    if (!st.isFile()) {
        throw new Error(`Fast predict API key file is not a regular file: ${filePath}`);
    }
    if (process.platform !== 'win32') {
        const mode = st.mode & 0o777;
        if ((mode & 0o077) !== 0) {
            throw new Error(
                `Fast predict API key file has unsafe permissions 0${mode.toString(8)} (${filePath}); must be 0600 or stricter`,
            );
        }
    }
    const key = fs.readFileSync(filePath, 'utf8').trim();
    if (!key) {
        throw new Error(`Fast predict API key file is empty: ${filePath}`);
    }
    return key;
}

export function parseFastReplyChoices(raw: string, maxChoices = DEFAULT_MAX_CHOICES): string[] {
    const lines = raw
        .split(/\r?\n/)
        .map((line) => line.replace(LIST_MARKER, '').replace(SPEAKER_PREFIX, '').trim())
        .filter((line) => line.length > 0);

    const choices: string[] = [];
    const seen = new Set<string>();

    for (let i = 0; i < lines.length; i += 1) {
        if (choices.length >= maxChoices) break;
        let text = lines[i]!.replace(/\s+/g, ' ').trim();
        const quoted = WRAPPING_QUOTES.exec(text);
        if (quoted) {
            text = (quoted[1] ?? quoted[2] ?? quoted[3] ?? quoted[4] ?? quoted[5] ?? '').trim();
        }
        text = text.replace(SPEAKER_PREFIX, '').trim();
        if (!text) continue;
        if (text.includes(SKIP_TOKEN)) {
            if (choices.length === 0) return [];
            continue;
        }
        if (i === 0 && i < lines.length - 1 && text.endsWith(':')) continue;
        if (text.length > MAX_CHOICE_CHARS) continue;
        if (AI_LEAK_RE.test(text)) continue;

        const letters = text.match(/[\p{L}\p{M}]/gu);
        if (!letters || letters.length < 2) continue;

        const key = text.toLowerCase().replace(NON_WORD, ' ').trim() || text;
        if (seen.has(key)) continue;
        seen.add(key);
        choices.push(text);
    }

    return choices;
}

export function sanitizeFastContinuation(raw: string, draft: string, stoppedByLength = false): string | null {
    if (!raw) return null;
    const firstLine = raw.split(/\r?\n/, 1)[0] ?? '';
    let text = firstLine.replace(/\s+/g, ' ');
    const trimmed = text.trim();
    if (!trimmed) return null;

    const quoted = WRAPPING_QUOTES.exec(trimmed);
    if (quoted) {
        text = (quoted[1] ?? quoted[2] ?? quoted[3] ?? quoted[4] ?? quoted[5] ?? '');
    }
    text = text.replace(SPEAKER_PREFIX, '');
    if (AI_LEAK_RE.test(text) || text.includes(SKIP_TOKEN)) return null;

    const cleanDraft = draft;
    if (cleanDraft.length > 0) {
        // Strip accidental full-draft repetition
        if (text.trimStart().toLowerCase().startsWith(cleanDraft.trimStart().toLowerCase())) {
            text = text.trimStart().slice(cleanDraft.trimStart().length);
        }
        if (/\s$/u.test(cleanDraft)) {
            text = text.replace(/^\s+/, '');
        } else {
            // If draft ends with a word (e.g. "Ich kom" or "Super, danke") and model anchored on it
            // ("komme gleich" or "danke für die Info"), strip the anchor while preserving any space after it!
            const tailWord = /([\p{L}\p{N}'-]+)$/u.exec(cleanDraft)?.[1];
            if (tailWord && text.trimStart().toLowerCase().startsWith(tailWord.toLowerCase())) {
                const anchored = text.trimStart();
                if (anchored.length <= tailWord.length) return null;
                text = anchored.slice(tailWord.length);
            } else if (
                !/^\s/u.test(text) &&
                ((/[\p{L}\p{N}]$/u.test(cleanDraft) && /^\p{Lu}/u.test(text)) ||
                    (/[.,!?;:]$/u.test(cleanDraft) && /^[\p{L}\p{N}]/u.test(text)))
            ) {
                // New capitalized word after a finished word (e.g. "aus dem" + "Tweet") or word after punctuation needs a space.
                text = ` ${text}`;
            }
        }
    } else {
        text = text.trim();
    }

    text = text.replace(/\s+$/, '');
    if (stoppedByLength && text && !/[.!?,;:\s]$/u.test(text)) {
        const lastSpace = text.lastIndexOf(' ');
        if (lastSpace > 4) {
            text = text.slice(0, lastSpace).trimEnd();
        }
    }
    if (text.length > MAX_CONTINUE_CHARS) {
        const cut = text.lastIndexOf(' ', MAX_CONTINUE_CHARS);
        text = cut > 20 ? text.slice(0, cut) : text.slice(0, MAX_CONTINUE_CHARS);
    }
    if (!text.trim()) return null;
    // Reject bare punctuation-only continuations (like "! 😊")
    if (!/[\p{L}\p{N}]/u.test(text)) return null;
    return text;
}

function formatTranscript(messages: readonly MessageRecord[], maxContextMessages: number): {
    readonly recent: readonly MessageRecord[];
    readonly transcript: string;
} {
    const recent = messages
        .filter(
            (m) =>
                m &&
                m.kind === 'regular' &&
                (m.direction === 'inbound' || m.direction === 'outbound') &&
                typeof m.text === 'string' &&
                m.text.trim().length > 0,
        )
        .slice(-maxContextMessages);

    const transcript = recent
        .map((m) => {
            const speaker = m.direction === 'outbound' ? 'Ich' : 'Partner';
            const clean = (m.text ?? '').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_MSG_CHARS);
            return `${speaker}: ${clean}`;
        })
        .join('\n');

    return { recent, transcript };
}

interface CacheEntry {
    readonly choices: readonly string[];
    readonly at: number;
}

interface OpenAiUsage {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
    readonly prompt_tokens_details?: { readonly cached_tokens?: number };
}

function formatUsageMetrics(usage: OpenAiUsage | null | undefined): string {
    if (!usage) return '';
    const parts: string[] = [];
    if (typeof usage.prompt_tokens === 'number' && Number.isFinite(usage.prompt_tokens)) {
        parts.push(`inTok=${usage.prompt_tokens}`);
    }
    const cached = usage.prompt_tokens_details?.cached_tokens;
    if (typeof cached === 'number' && Number.isFinite(cached)) {
        parts.push(`cachedTok=${cached}`);
    }
    if (typeof usage.completion_tokens === 'number' && Number.isFinite(usage.completion_tokens)) {
        parts.push(`outTok=${usage.completion_tokens}`);
    }
    return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}

/**
 * Low-latency OpenAI-compatible prediction client (e.g. Fireworks Ultra-fast) using a
 * dedicated persistent keep-alive undici Agent isolated from Threema's SPKI pinner.
 */
export class FastApiPredictService {
    private readonly _enabled: boolean;
    private readonly _chatUrl: string;
    private readonly _model: string;
    private readonly _apiKey: string | null;
    private readonly _reasoningEffort: string | undefined;
    private readonly _timeoutMs: number;
    private readonly _maxChoices: number;
    private readonly _maxContextMessages: number;
    private readonly _logger: Pick<Console, 'info' | 'warn' | 'error'>;
    private readonly _agent: Agent | null;

    private _cache = new Map<string, CacheEntry>();
    private _inFlight = new Map<string, Promise<FastReplyResult | null>>();
    private _failures = 0;
    private _openUntil = 0;
    private _halfOpenProbeInFlight = false;

    constructor(
        config: FastPredictConfig | undefined,
        logger: Pick<Console, 'info' | 'warn' | 'error'> = console,
    ) {
        this._logger = logger;
        if (!config || config.enabled !== true || !config.baseUrl || !config.model) {
            this._enabled = false;
            this._chatUrl = '';
            this._model = '';
            this._apiKey = null;
            this._reasoningEffort = undefined;
            this._timeoutMs = DEFAULT_TIMEOUT_MS;
            this._maxChoices = DEFAULT_MAX_CHOICES;
            this._maxContextMessages = DEFAULT_MAX_CONTEXT_MESSAGES;
            this._agent = null;
            return;
        }

        const baseUrl = isAllowedEndpointUrl(config.baseUrl.trim());
        this._chatUrl = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
        this._model = config.model.trim();
        this._apiKey = config.apiKeyFile ? readPrivateApiKeyFile(config.apiKeyFile) : (config.apiKey?.trim() || null);
        this._reasoningEffort = config.reasoningEffort;
        this._timeoutMs = Math.max(1_000, config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        this._maxChoices = Math.max(1, Math.min(5, config.maxChoices ?? DEFAULT_MAX_CHOICES));
        this._maxContextMessages = Math.max(2, Math.min(20, config.maxContextMessages ?? DEFAULT_MAX_CONTEXT_MESSAGES));
        this._enabled = true;
        this._agent = new Agent({
            connections: 4,
            keepAliveTimeout: 60_000,
            keepAliveMaxTimeout: 120_000,
            connectTimeout: this._timeoutMs,
            headersTimeout: this._timeoutMs,
            bodyTimeout: this._timeoutMs,
            connect: { rejectUnauthorized: true },
        });
    }

    private _circuitState(now = Date.now()): 'closed' | 'open' | 'half-open' {
        if (this._openUntil === 0) return 'closed';
        if (now < this._openUntil) return 'open';
        return 'half-open';
    }

    private _recordSuccess(): void {
        this._failures = 0;
        this._openUntil = 0;
        this._halfOpenProbeInFlight = false;
    }

    private _recordFailure(): void {
        this._halfOpenProbeInFlight = false;
        this._failures += 1;
        if (this._failures >= CIRCUIT_FAILURE_THRESHOLD) {
            this._openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
        }
    }

    private _admitRequest(): boolean {
        if (!this._enabled || !this._agent) return false;
        const st = this._circuitState();
        if (st === 'open') return false;
        if (st === 'half-open') {
            if (this._halfOpenProbeInFlight) return false;
            this._halfOpenProbeInFlight = true;
        }
        return true;
    }

    getStatus(): FastPredictStatus {
        const circuit = this._circuitState();
        return {
            available: this._enabled && circuit !== 'open',
            model: this._enabled ? this._model : null,
            circuit,
        };
    }

    close(): void {
        if (this._agent) {
            void this._agent.close().catch(() => undefined);
        }
    }

    private _buildHeaders(): Record<string, string> {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (this._apiKey) {
            headers.authorization = `Bearer ${this._apiKey}`;
        }
        return headers;
    }

    async predictReplies(params: {
        readonly chatId: string;
        readonly messages: readonly MessageRecord[];
        readonly signal?: AbortSignal;
    }): Promise<FastReplyResult | null> {
        if (!this._enabled || !this._agent) return null;
        const { recent, transcript } = formatTranscript(params.messages, this._maxContextMessages);
        const last = recent.length > 0 ? recent[recent.length - 1]! : null;
        if (!last || last.direction !== 'inbound' || !transcript) {
            return null;
        }

        const cacheKey = `${params.chatId}\u0000${last.id}`;
        const now = Date.now();
        const cached = this._cache.get(cacheKey);
        if (cached && now - cached.at < CACHE_TTL_MS) {
            this._logger.info(`[fast-predict] reply cache-hit model=${this._model} choices=${cached.choices.length}`);
            return {
                choices: cached.choices,
                model: this._model,
                latencyMs: 0,
                cached: true,
            };
        }

        const existing = this._inFlight.get(cacheKey);
        if (existing) {
            return existing;
        }

        if (!this._admitRequest()) return null;

        const promise = (async (): Promise<FastReplyResult | null> => {
            const t0 = performance.now();
            const ctrl = new AbortController();
            const onOuterAbort = () => ctrl.abort();
            params.signal?.addEventListener('abort', onOuterAbort, { once: true });
            const timer = setTimeout(() => ctrl.abort(), this._timeoutMs);

            try {
                const body: Record<string, unknown> = {
                    model: this._model,
                    messages: [
                        { role: 'system', content: REPLY_SYSTEM_PROMPT },
                        { role: 'user', content: transcript },
                    ],
                    temperature: 0.2,
                    max_tokens: 96,
                    stream: false,
                    ...(this._reasoningEffort ? { reasoning_effort: this._reasoningEffort } : {}),
                };
                const res = await undiciFetch(this._chatUrl, {
                    method: 'POST',
                    headers: this._buildHeaders(),
                    body: JSON.stringify(body),
                    signal: ctrl.signal,
                    dispatcher: this._agent!,
                });
                if (!res.ok) {
                    this._recordFailure();
                    this._logger.warn(`[fast-predict] reply HTTP ${res.status} model=${this._model}`);
                    return null;
                }
                const data = (await res.json()) as {
                    choices?: Array<{ message?: { content?: string } }>;
                    usage?: OpenAiUsage | null;
                };
                const raw = data?.choices?.[0]?.message?.content ?? '';
                const choices = parseFastReplyChoices(raw, this._maxChoices);
                const latencyMs = Math.round(performance.now() - t0);
                const tokStr = formatUsageMetrics(data?.usage);
                this._recordSuccess();
                if (choices.length === 0) {
                    this._logger.info(
                        `[fast-predict] reply skip model=${this._model} latencyMs=${latencyMs}${tokStr}`,
                    );
                    return null;
                }

                if (this._cache.size >= CACHE_LIMIT) {
                    const oldest = this._cache.keys().next().value;
                    if (oldest !== undefined) this._cache.delete(oldest);
                }
                this._cache.set(cacheKey, { choices, at: Date.now() });
                this._logger.info(
                    `[fast-predict] reply ok model=${this._model} choices=${choices.length} latencyMs=${latencyMs}${tokStr}`,
                );
                return { choices, model: this._model, latencyMs, cached: false };
            } catch (err) {
                if (!params.signal?.aborted) {
                    this._recordFailure();
                    this._logger.warn(`[fast-predict] reply error: ${String((err as Error)?.message ?? err)}`);
                } else {
                    this._halfOpenProbeInFlight = false;
                }
                return null;
            } finally {
                clearTimeout(timer);
                params.signal?.removeEventListener('abort', onOuterAbort);
            }
        })();

        this._inFlight.set(cacheKey, promise);
        try {
            return await promise;
        } finally {
            if (this._inFlight.get(cacheKey) === promise) {
                this._inFlight.delete(cacheKey);
            }
        }
    }

    async predictStream(params: {
        readonly messages: readonly MessageRecord[];
        readonly draft: string;
        readonly signal?: AbortSignal;
        readonly onPartial?: (partial: { readonly suffix: string; readonly mode: 'reply' | 'continue'; readonly model: string }) => void;
    }): Promise<FastContinueResult | null> {
        if (!this._admitRequest()) return null;

        const mode: 'reply' | 'continue' = params.draft.length === 0 ? 'reply' : 'continue';
        const { recent, transcript } = formatTranscript(params.messages, Math.min(8, this._maxContextMessages));
        if (mode === 'reply') {
            const last = recent.length > 0 ? recent[recent.length - 1]! : null;
            if (!last || last.direction !== 'inbound') {
                this._halfOpenProbeInFlight = false;
                return null;
            }
        }

        const tailWord =
            mode === 'continue' && !/\s$/u.test(params.draft)
                ? (/([\p{L}\p{N}'-]+)$/u.exec(params.draft)?.[1] ?? null)
                : null;
        const systemPrompt =
            mode === 'reply'
                ? REPLY_SYSTEM_PROMPT
                : tailWord
                  ? CONTINUE_WORD_SYSTEM_PROMPT
                  : CONTINUE_SPACE_SYSTEM_PROMPT;
        const userPrompt =
            mode === 'reply'
                ? transcript
                : tailWord
                  ? `${transcript ? `Chatverlauf:\n${transcript}\n\n` : ''}<draft>${params.draft}</draft>\n<last_word>${tailWord}</last_word>`
                  : `${transcript ? `Chatverlauf:\n${transcript}\n\n` : ''}<draft>${params.draft}</draft>`;

        const t0 = performance.now();
        const ctrl = new AbortController();
        const onOuterAbort = () => ctrl.abort();
        params.signal?.addEventListener('abort', onOuterAbort, { once: true });
        const timer = setTimeout(() => ctrl.abort(), this._timeoutMs);

        try {
            const body: Record<string, unknown> = {
                model: this._model,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt },
                ],
                temperature: mode === 'reply' ? 0.2 : 0.1,
                max_tokens: mode === 'reply' ? 32 : 28,
                stream: true,
                stream_options: { include_usage: true },
                ...(this._reasoningEffort ? { reasoning_effort: this._reasoningEffort } : {}),
            };
            const res = await undiciFetch(this._chatUrl, {
                method: 'POST',
                headers: this._buildHeaders(),
                body: JSON.stringify(body),
                signal: ctrl.signal,
                dispatcher: this._agent!,
            });
            if (!res.ok || !res.body) {
                this._recordFailure();
                this._logger.warn(`[fast-predict] stream HTTP ${res.status} model=${this._model}`);
                return null;
            }

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let sseBuf = '';
            let rawAcc = '';
            let lastEmitted = '';
            let hitNewline = false;
            let stoppedByLength = false;
            let streamUsage: OpenAiUsage | null = null;

            try {
                while (!hitNewline) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    sseBuf += decoder.decode(value, { stream: true });
                    const frames = sseBuf.split('\n\n');
                    sseBuf = frames.pop() ?? '';
                    for (const frame of frames) {
                        for (const rawLine of frame.split('\n')) {
                            const line = rawLine.trim();
                            if (!line.startsWith('data:')) continue;
                            const payload = line.slice(5).trim();
                            if (!payload || payload === '[DONE]') continue;
                            let ev: {
                                choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
                                usage?: OpenAiUsage | null;
                            };
                            try {
                                ev = JSON.parse(payload) as {
                                    choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
                                    usage?: OpenAiUsage | null;
                                };
                            } catch {
                                continue;
                            }
                            if (ev.usage) {
                                streamUsage = ev.usage;
                            }
                            if (ev.choices?.[0]?.finish_reason === 'length') {
                                stoppedByLength = true;
                            }
                            const delta = ev.choices?.[0]?.delta?.content;
                            if (typeof delta === 'string' && delta.length > 0) {
                                const nlIdx = delta.indexOf('\n');
                                if (nlIdx >= 0) {
                                    rawAcc += delta.slice(0, nlIdx);
                                    hitNewline = true;
                                } else {
                                    rawAcc += delta;
                                }
                                const accTrim = rawAcc.trimStart();
                                const waitingForAnchor =
                                    (tailWord !== null &&
                                        accTrim.length <= tailWord.length &&
                                        tailWord.toLowerCase().startsWith(accTrim.toLowerCase())) ||
                                    (accTrim.startsWith('[') && SKIP_TOKEN.startsWith(accTrim.toUpperCase()));
                                if (!waitingForAnchor) {
                                    const cleaned = sanitizeFastContinuation(rawAcc, params.draft);
                                    if (cleaned && cleaned !== lastEmitted) {
                                        lastEmitted = cleaned;
                                        params.onPartial?.({ suffix: cleaned, mode, model: this._model });
                                    }
                                }
                                if (hitNewline) break;
                            }
                        }
                        if (hitNewline) break;
                    }
                }
            } finally {
                if (hitNewline) {
                    void reader.cancel().catch(() => undefined);
                }
                try {
                    reader.releaseLock();
                } catch {
                    // ignore
                }
            }

            this._recordSuccess();
            const latencyMs = Math.round(performance.now() - t0);
            const tokStr = formatUsageMetrics(streamUsage);
            const finalSuffix = sanitizeFastContinuation(rawAcc, params.draft, stoppedByLength);
            if (!finalSuffix) {
                this._logger.info(
                    `[fast-predict] ${mode} skip model=${this._model} latencyMs=${latencyMs}${tokStr}`,
                );
                return null;
            }
            this._logger.info(
                `[fast-predict] ${mode} ok model=${this._model} chars=${finalSuffix.length} latencyMs=${latencyMs}${tokStr}`,
            );
            return {
                suffix: finalSuffix,
                mode,
                model: this._model,
                latencyMs,
            };
        } catch (err) {
            if (!params.signal?.aborted) {
                this._recordFailure();
                this._logger.warn(`[fast-predict] stream error: ${String((err as Error)?.message ?? err)}`);
            } else {
                this._halfOpenProbeInFlight = false;
            }
            return null;
        } finally {
            clearTimeout(timer);
            params.signal?.removeEventListener('abort', onOuterAbort);
        }
    }
}
