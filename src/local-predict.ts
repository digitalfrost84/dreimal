import * as http from 'node:http';

import type { MessageRecord } from './runtime-types.ts';

export interface LocalPredictStatus {
    readonly available: boolean;
    readonly model: string | null;
    readonly circuit: 'closed' | 'open' | 'half-open';
}

export interface LocalPredictResult {
    readonly suffix: string;
    readonly mode: 'continue' | 'reply';
    readonly model: string;
    readonly latencyMs: number;
}

export interface LocalPredictOptions {
    readonly baseUrl?: string;
    readonly timeoutMs?: number;
    readonly maxContextMessages?: number;
    readonly logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

const DEFAULT_BASE_URL = 'http://127.0.0.1:18821';
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_CONTEXT_MESSAGES = 4;
const MAX_MSG_CHARS = 140;
const MAX_DRAFT_CHARS = 400;
const MAX_SUFFIX_CHARS = 96;
const CONTINUE_MAX_TOKENS = 14;
const REPLY_MAX_TOKENS = 16;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 15_000;
const STATUS_CACHE_TTL_MS = 10_000;

const SYSTEM_PROMPT =
    'Schreibe direkt als Mensch die nächste kurze, lockere Chat-Nachricht (DE/EN, 1 Zeile, keine Anführungszeichen, keine KI-Hinweise):';

function isLoopbackHost(hostname: string): boolean {
    const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return h === '127.0.0.1' || h === '::1' || h === 'localhost';
}

export function escapeGbnfLiteral(str: string): string {
    return str
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r/g, '')
        .replace(/\n/g, '\\n')
        .replace(/\t/g, '\\t');
}

/**
 * Token-healing boundary split: moves a trailing partial word (or trailing space + word)
 * from the prompt into a GBNF grammar prefix so BPE tokenizers do not split the word
 * unnaturally across the prompt boundary.
 */
export function splitDraftForHealing(draft: string): { prefixPrompt: string; healPrefix: string } {
    if (!draft) return { prefixPrompt: '', healPrefix: '' };
    const m = /([ \t]+[\p{L}\p{M}']*|[ \t]+|[\p{L}\p{M}']+)$/u.exec(draft);
    if (!m) return { prefixPrompt: draft, healPrefix: '' };
    return {
        prefixPrompt: draft.slice(0, m.index),
        healPrefix: m[0],
    };
}

function sanitizeTurnText(raw: string): string {
    return raw.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_MSG_CHARS);
}

/**
 * Build a strict alternating Gemma-3 chat-turn prompt ending in `<start_of_turn>model\n<prefill>`.
 * Consecutive same-side messages are merged with `\n` so turn alternation is always valid.
 */
export function buildGemmaPredictPrompt(
    messages: readonly MessageRecord[],
    prefill: string,
    maxContextMessages = DEFAULT_MAX_CONTEXT_MESSAGES,
): { prompt: string; lastDirection: 'inbound' | 'outbound' | null } {
    const recent = messages
        .filter((m) => m && m.kind === 'regular' && (m.direction === 'inbound' || m.direction === 'outbound') && typeof m.text === 'string' && m.text.trim().length > 0)
        .slice(-maxContextMessages);

    const lastDirection = recent.length > 0 ? (recent[recent.length - 1]!.direction as 'inbound' | 'outbound') : null;

    // Collapse consecutive messages from the same side into alternating user/model turns.
    const turns: Array<{ role: 'user' | 'model'; text: string }> = [];
    for (const msg of recent) {
        const role: 'user' | 'model' = msg.direction === 'outbound' ? 'model' : 'user';
        const text = sanitizeTurnText(msg.text ?? '');
        if (!text) continue;
        const prev = turns[turns.length - 1];
        if (prev && prev.role === role) {
            prev.text = `${prev.text}\n${text}`;
        } else {
            turns.push({ role, text });
        }
    }

    // Gemma-3 expects the conversation to start with a `user` turn and end with `user` before `model` replies.
    if (turns.length === 0 || turns[0]!.role !== 'user') {
        turns.unshift({ role: 'user', text: '(Beginn des Chats)' });
    }
    if (turns[turns.length - 1]!.role === 'model') {
        // User is sending another follow-up message after their own last message.
        turns.push({ role: 'user', text: '(Fortsetzung)' });
    }

    let prompt = `<start_of_turn>user\n${SYSTEM_PROMPT}\n\n${turns[0]!.text}<end_of_turn>\n`;
    for (let i = 1; i < turns.length; i += 1) {
        const t = turns[i]!;
        prompt += `<start_of_turn>${t.role}\n${t.text}<end_of_turn>\n`;
    }
    prompt += `<start_of_turn>model\n${prefill}`;
    return { prompt, lastDirection };
}

/**
 * Sanitize raw completion output into a clean single-line ghost suffix.
 * Drops empty, quote-wrapped noise, punctuation-only fragments, and mid-word cutoffs.
 */
export function sanitizePredictionSuffix(
    rawContent: string,
    healPrefix: string,
    mode: 'continue' | 'reply',
    stoppedByLimit = false,
): string | null {
    let text = rawContent.replace(/\r/g, '');
    const nl = text.indexOf('\n');
    if (nl >= 0) text = text.slice(0, nl);
    text = text.replace(/<end_of_turn>.*$/s, '');

    if (healPrefix) {
        if (text.startsWith(healPrefix)) {
            text = text.slice(healPrefix.length);
        } else if (healPrefix === ' ' && !/^[\s,.;:!?…)\]}"']/u.test(text)) {
            // Zero-GBNF space continuation: accept word-initial tokens even if tokenizer omitted leading space.
        } else {
            return null;
        }
    }

    // Strip surrounding quotes if the model wrapped a full reply.
    if (mode === 'reply') {
        text = text.trim();
        if (
            (text.startsWith('"') && text.endsWith('"')) ||
            (text.startsWith('„') && text.endsWith('“')) ||
            (text.startsWith("'") && text.endsWith("'"))
        ) {
            text = text.slice(1, -1).trim();
        }
    } else {
        text = text.replace(/\s+$/u, '');
    }

    // If generation hit n_predict mid-word, drop the dangling final partial word cleanly.
    if (stoppedByLimit && text && !/[.!?,;:\s]$/u.test(text)) {
        const lastSpace = text.lastIndexOf(' ');
        if (lastSpace > 2) {
            text = text.slice(0, lastSpace).trimEnd();
        }
    }

    if (!text) return null;

    // Reject accidental assistant/AI persona leakage from instruct weights.
    if (/\b(?:sprachmodell|language model|ki-assistent|ai assistant|als ki|as an ai)\b/i.test(text)) {
        return null;
    }

    // Must contain at least two letters (avoid pure "!" / "?" / emoji ghosts).
    const letters = text.match(/[\p{L}\p{M}]/gu);
    if (!letters || letters.length < 2) return null;

    // Cap overly long outputs cleanly at the last word boundary.
    if (text.length > MAX_SUFFIX_CHARS) {
        const cut = text.slice(0, MAX_SUFFIX_CHARS);
        const lastSpace = cut.lastIndexOf(' ');
        text = lastSpace > 8 ? cut.slice(0, lastSpace) : cut;
    }

    return text.length > 0 ? text : null;
}

export class LocalPredictService {
    private readonly _host: string;
    private readonly _port: number;
    private readonly _timeoutMs: number;
    private readonly _maxContextMessages: number;
    private readonly _logger: Pick<Console, 'info' | 'warn' | 'error'>;

    private _failures = 0;
    private _openUntil = 0;
    private _halfOpenProbeInFlight = false;
    private _activeAbort: AbortController | null = null;
    private _statusCache: { at: number; status: LocalPredictStatus } | null = null;
    private _modelAlias = 'gemma-3-1b-it';

    constructor(options: LocalPredictOptions = {}) {
        const rawUrl = options.baseUrl ?? process.env.THREEMA_PREDICT_LLM_URL ?? DEFAULT_BASE_URL;
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' || !isLoopbackHost(parsed.hostname)) {
            throw new Error(`LocalPredictService only allows loopback http:// URLs, got: ${rawUrl}`);
        }
        this._host = parsed.hostname;
        this._port = parsed.port ? Number(parsed.port) : 80;
        this._timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this._maxContextMessages = options.maxContextMessages ?? DEFAULT_MAX_CONTEXT_MESSAGES;
        this._logger = options.logger ?? console;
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

    private _httpRequest(
        method: 'GET' | 'POST',
        reqPath: string,
        body: string | null,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<{ status: number; body: string }> {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(new Error('Aborted'));
                return;
            }
            const headers: Record<string, string | number> = {};
            let payloadBuf: Buffer | null = null;
            if (body !== null) {
                payloadBuf = Buffer.from(body, 'utf8');
                headers['content-type'] = 'application/json; charset=utf-8';
                headers['content-length'] = payloadBuf.length;
            }
            const req = http.request(
                {
                    host: this._host,
                    port: this._port,
                    method,
                    path: reqPath,
                    headers,
                    timeout: timeoutMs,
                },
                (res) => {
                    const chunks: Buffer[] = [];
                    let total = 0;
                    res.on('data', (chunk: Buffer) => {
                        total += chunk.length;
                        if (total <= 256 * 1024) {
                            chunks.push(chunk);
                        }
                    });
                    res.on('end', () => {
                        cleanup();
                        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
                    });
                    res.on('error', (err) => {
                        cleanup();
                        reject(err);
                    });
                },
            );
            const onAbort = () => {
                cleanup();
                req.destroy(new Error('Aborted'));
                reject(new Error('Aborted'));
            };
            const cleanup = () => {
                signal?.removeEventListener('abort', onAbort);
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            req.on('timeout', () => {
                cleanup();
                req.destroy(new Error('Local LLM request timed out'));
                reject(new Error('Local LLM request timed out'));
            });
            req.on('error', (err) => {
                cleanup();
                reject(err);
            });
            if (payloadBuf) req.write(payloadBuf);
            req.end();
        });
    }

    async getStatus(force = false): Promise<LocalPredictStatus> {
        const now = Date.now();
        if (!force && this._statusCache && now - this._statusCache.at < STATUS_CACHE_TTL_MS) {
            return { ...this._statusCache.status, circuit: this._circuitState(now) };
        }
        try {
            const health = await this._httpRequest('GET', '/health', null, 800);
            if (health.status !== 200) {
                const status: LocalPredictStatus = { available: false, model: null, circuit: this._circuitState(now) };
                this._statusCache = { at: now, status };
                return status;
            }
            try {
                const props = await this._httpRequest('GET', '/props', null, 800);
                if (props.status === 200) {
                    const parsed = JSON.parse(props.body) as { model_alias?: unknown };
                    if (typeof parsed.model_alias === 'string' && parsed.model_alias.trim()) {
                        this._modelAlias = parsed.model_alias.trim();
                    }
                }
            } catch {
                // Keep default alias
            }
            const status: LocalPredictStatus = {
                available: true,
                model: this._modelAlias,
                circuit: this._circuitState(now),
            };
            this._statusCache = { at: now, status };
            return status;
        } catch {
            const status: LocalPredictStatus = { available: false, model: null, circuit: this._circuitState(now) };
            this._statusCache = { at: now, status };
            return status;
        }
    }

    async predict(params: {
        readonly messages: readonly MessageRecord[];
        readonly draft: string;
        readonly signal?: AbortSignal;
    }): Promise<LocalPredictResult | null> {
        const now = Date.now();
        const state = this._circuitState(now);
        if (state === 'open') return null;
        if (state === 'half-open') {
            if (this._halfOpenProbeInFlight) return null;
            this._halfOpenProbeInFlight = true;
        }

        const rawDraft = typeof params.draft === 'string' ? params.draft : '';
        if (rawDraft.length > MAX_DRAFT_CHARS) return null;
        if (rawDraft.trimStart().startsWith('/')) return null;

        const mode: 'continue' | 'reply' = rawDraft.length === 0 ? 'reply' : 'continue';
        const { prefixPrompt, healPrefix } = mode === 'continue'
            ? splitDraftForHealing(rawDraft)
            : { prefixPrompt: '', healPrefix: '' };

        const { prompt, lastDirection } = buildGemmaPredictPrompt(
            params.messages,
            prefixPrompt,
            this._maxContextMessages,
        );

        // Only suggest an empty-composer reply when the partner spoke last.
        if (mode === 'reply' && lastDirection !== 'inbound') {
            if (state === 'half-open') this._halfOpenProbeInFlight = false;
            return null;
        }

        // Latest-wins cancellation: preempt any stale generation on our single-slot local server.
        if (this._activeAbort) {
            this._activeAbort.abort();
        }
        const localAbort = new AbortController();
        this._activeAbort = localAbort;
        const onOuterAbort = () => localAbort.abort();
        params.signal?.addEventListener('abort', onOuterAbort, { once: true });

        const payload: Record<string, unknown> = {
            prompt,
            id_slot: 0,
            n_predict: mode === 'reply' ? REPLY_MAX_TOKENS : CONTINUE_MAX_TOKENS,
            temperature: 0.0,
            repeat_penalty: 1.05,
            cache_prompt: true,
            stop: ['\n', '<end_of_turn>'],
        };
        // Skip 262k-vocab CPU GBNF grammar on trailing spaces (SentencePiece naturally emits leading space);
        // keep GBNF strictly for mid-word partial token healing.
        if (healPrefix && healPrefix.trim().length > 0) {
            payload.grammar = `root ::= "${escapeGbnfLiteral(healPrefix)}" [^\\n]{1,64}`;
        }

        const t0 = performance.now();
        try {
            const res = await this._httpRequest(
                'POST',
                '/completion',
                JSON.stringify(payload),
                this._timeoutMs,
                localAbort.signal,
            );
            if (res.status !== 200) {
                this._recordFailure();
                return null;
            }
            const parsed = JSON.parse(res.body) as { content?: unknown; stopped_limit?: unknown };
            this._recordSuccess();
            const rawContent = typeof parsed.content === 'string' ? parsed.content : '';
            const suffix = sanitizePredictionSuffix(rawContent, healPrefix, mode, parsed.stopped_limit === true);
            if (!suffix) return null;
            return {
                suffix,
                mode,
                model: this._modelAlias,
                latencyMs: Math.round(performance.now() - t0),
            };
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg !== 'Aborted') {
                this._recordFailure();
                this._logger.warn(`[local-predict] unavailable: ${msg}`);
            } else if (state === 'half-open') {
                this._halfOpenProbeInFlight = false;
            }
            return null;
        } finally {
            params.signal?.removeEventListener('abort', onOuterAbort);
            if (this._activeAbort === localAbort) {
                this._activeAbort = null;
            }
        }
    }

    /**
     * Stream tokens directly from loopback `llama-server` (`stream: true`) so the browser renders
     * the first word at ~110–180 ms TTFT while words 2–6 flow in smoothly behind it.
     */
    async predictStream(params: {
        readonly messages: readonly MessageRecord[];
        readonly draft: string;
        readonly signal?: AbortSignal;
        readonly onPartial: (update: { readonly suffix: string; readonly mode: 'continue' | 'reply'; readonly model: string }) => void;
    }): Promise<LocalPredictResult | null> {
        const now = Date.now();
        const state = this._circuitState(now);
        if (state === 'open') return null;
        if (state === 'half-open') {
            if (this._halfOpenProbeInFlight) return null;
            this._halfOpenProbeInFlight = true;
        }

        const rawDraft = typeof params.draft === 'string' ? params.draft : '';
        if (rawDraft.length > MAX_DRAFT_CHARS) return null;
        if (rawDraft.trimStart().startsWith('/')) return null;

        const mode: 'continue' | 'reply' = rawDraft.length === 0 ? 'reply' : 'continue';
        const { prefixPrompt, healPrefix } = mode === 'continue'
            ? splitDraftForHealing(rawDraft)
            : { prefixPrompt: '', healPrefix: '' };

        const { prompt, lastDirection } = buildGemmaPredictPrompt(
            params.messages,
            prefixPrompt,
            this._maxContextMessages,
        );

        if (mode === 'reply' && lastDirection !== 'inbound') {
            if (state === 'half-open') this._halfOpenProbeInFlight = false;
            return null;
        }

        if (this._activeAbort) {
            this._activeAbort.abort();
        }
        const localAbort = new AbortController();
        this._activeAbort = localAbort;
        const onOuterAbort = () => localAbort.abort();
        params.signal?.addEventListener('abort', onOuterAbort, { once: true });

        const payload: Record<string, unknown> = {
            prompt,
            id_slot: 0,
            n_predict: mode === 'reply' ? REPLY_MAX_TOKENS : CONTINUE_MAX_TOKENS,
            temperature: 0.0,
            repeat_penalty: 1.05,
            cache_prompt: true,
            stream: true,
            stop: ['\n', '<end_of_turn>'],
        };
        if (healPrefix && healPrefix.trim().length > 0) {
            payload.grammar = `root ::= "${escapeGbnfLiteral(healPrefix)}" [^\\n]{1,64}`;
        }

        const t0 = performance.now();
        try {
            const { rawContent, stoppedByLimit } = await new Promise<{ rawContent: string; stoppedByLimit: boolean }>(
                (resolve, reject) => {
                    if (localAbort.signal.aborted) {
                        reject(new Error('Aborted'));
                        return;
                    }
                    const payloadBuf = Buffer.from(JSON.stringify(payload), 'utf8');
                    let acc = '';
                    let sseBuf = '';
                    let lastEmitted = '';
                    let stoppedLimit = false;
                    let settled = false;

                    const finish = (fn: () => void) => {
                        if (settled) return;
                        settled = true;
                        localAbort.signal.removeEventListener('abort', onAbort);
                        fn();
                    };

                    const req = http.request(
                        {
                            host: this._host,
                            port: this._port,
                            method: 'POST',
                            path: '/completion',
                            headers: {
                                'content-type': 'application/json; charset=utf-8',
                                'content-length': payloadBuf.length,
                            },
                            timeout: this._timeoutMs,
                        },
                        (res) => {
                            if ((res.statusCode ?? 0) !== 200) {
                                res.resume();
                                finish(() => reject(new Error(`Local LLM HTTP ${res.statusCode ?? 0}`)));
                                return;
                            }
                            res.setEncoding('utf8');
                            res.on('data', (chunk: string) => {
                                sseBuf += chunk;
                                const lines = sseBuf.split('\n');
                                sseBuf = lines.pop() ?? '';
                                for (const rawLine of lines) {
                                    const line = rawLine.trim();
                                    if (!line.startsWith('data:')) continue;
                                    const dataStr = line.slice(5).trim();
                                    if (!dataStr || dataStr === '[DONE]') continue;
                                    let ev: { content?: unknown; stop?: unknown; stopped_limit?: unknown };
                                    try {
                                        ev = JSON.parse(dataStr) as { content?: unknown; stop?: unknown; stopped_limit?: unknown };
                                    } catch {
                                        continue;
                                    }
                                    if (typeof ev.content === 'string' && ev.content.length > 0) {
                                        acc += ev.content;
                                        const partial = sanitizePredictionSuffix(acc, healPrefix, mode, false);
                                        if (partial && partial !== lastEmitted) {
                                            lastEmitted = partial;
                                            params.onPartial({ suffix: partial, mode, model: this._modelAlias });
                                        }
                                    }
                                    if (ev.stopped_limit === true) {
                                        stoppedLimit = true;
                                    }
                                }
                            });
                            res.on('end', () => finish(() => resolve({ rawContent: acc, stoppedByLimit: stoppedLimit })));
                            res.on('error', (err) => finish(() => reject(err)));
                        },
                    );
                    const onAbort = () => {
                        req.destroy(new Error('Aborted'));
                        finish(() => reject(new Error('Aborted')));
                    };
                    localAbort.signal.addEventListener('abort', onAbort, { once: true });
                    req.on('timeout', () => {
                        req.destroy(new Error('Local LLM request timed out'));
                        finish(() => reject(new Error('Local LLM request timed out')));
                    });
                    req.on('error', (err) => finish(() => reject(err)));
                    req.write(payloadBuf);
                    req.end();
                },
            );
            this._recordSuccess();
            const suffix = sanitizePredictionSuffix(rawContent, healPrefix, mode, stoppedByLimit);
            if (!suffix) return null;
            return {
                suffix,
                mode,
                model: this._modelAlias,
                latencyMs: Math.round(performance.now() - t0),
            };
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg !== 'Aborted') {
                this._recordFailure();
                this._logger.warn(`[local-predict] stream unavailable: ${msg}`);
            } else if (state === 'half-open') {
                this._halfOpenProbeInFlight = false;
            }
            return null;
        } finally {
            params.signal?.removeEventListener('abort', onOuterAbort);
            if (this._activeAbort === localAbort) {
                this._activeAbort = null;
            }
        }
    }
}
