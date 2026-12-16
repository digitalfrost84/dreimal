import { performance } from 'node:perf_hooks';
import { Agent, fetch as undiciFetch } from 'undici';

import type { MessageRecord } from './runtime-types.ts';

export interface BaseWordPredictOptions {
    readonly baseUrl?: string;
    readonly timeoutMs?: number;
    readonly logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

export interface BaseWordPredictStatus {
    readonly available: boolean;
    readonly model: string | null;
    readonly circuit: 'closed' | 'open' | 'half-open';
}

export interface BaseWordResult {
    readonly suffix: string;
    readonly confidence: number;
    readonly model: string;
    readonly latencyMs: number;
}

const DEFAULT_BASE_URL = 'http://127.0.0.1:18821';
const DEFAULT_TIMEOUT_MS = 1600;
const HEALTH_CACHE_MS = 10_000;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 30_000;
const MAX_MSG_CHARS = 140;
const MAX_WORD_CHARS = 32;
const AFTER_SPACE_MIN_CONFIDENCE = 0.22;
const MID_WORD_MIN_CONFIDENCE = 0.08;

const WORD_CHAR_RE = /^[\p{L}\p{N}'-]$/u;
const WORD_ONLY_RE = /^[\p{L}\p{N}'-]+$/u;

function assertLoopbackUrl(raw: string): string {
    const u = new URL(raw);
    if (u.protocol !== 'http:') {
        throw new Error(`BaseWordPredictService must use http:// loopback URL: ${raw}`);
    }
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost' && u.hostname !== '::1' && u.hostname !== '[::1]') {
        throw new Error(`BaseWordPredictService must bind to loopback only: ${raw}`);
    }
    return raw.replace(/\/+$/, '');
}

function escapeGbnfLiteral(s: string): string {
    return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '').replace(/\n/g, '\\n');
}

/**
 * Token-healing split at the current word boundary:
 * separates the optional leading space + typed prefix from the preceding context so
 * BPE tokens (which fold leading spaces into word tokens) stay intact.
 */
export function splitWordHeal(before: string, prefix: string): {
    readonly promptTail: string;
    readonly target: string;
} {
    if (prefix.length > 0) {
        const trailingSpace = /[ \t]$/.test(before) ? before.slice(-1) : '';
        const promptTail = trailingSpace ? before.slice(0, -1) : before;
        return { promptTail, target: trailingSpace + prefix };
    }
    const trailingSpace = /[ \t]$/.test(before) ? before.slice(-1) : '';
    const promptTail = trailingSpace ? before.slice(0, -1) : before;
    return { promptTail, target: trailingSpace };
}

/**
 * Single-word GBNF grammar:
 * spells the exact token-healed target, then lets the base model choose either
 * immediate word boundary (prefix is already a complete word -> returns null) or
 * word-character continuation up to the first word boundary.
 */
export function buildSingleWordGrammar(target: string, requireNonEmptyWord: boolean): string {
    const wordTail = requireNonEmptyWord
        ? '[a-zA-Z0-9äöüÄÖÜß\'-]+'
        : '[a-zA-Z0-9äöüÄÖÜß\'-]*';
    return `root ::= "${escapeGbnfLiteral(target)}" ${wordTail} (" " | "." | "," | "!" | "?" | "\\n")`;
}

interface LlamaProbStep {
    readonly token?: string;
    readonly logprob?: number;
    readonly top_logprobs?: ReadonlyArray<{ readonly token?: string; readonly logprob?: number }>;
}

/**
 * Extract the single-word suffix and calibrated conditional confidence P(word | prefix)
 * from a llama-server `/completion` response.
 *
 * Crucially, only tokens AFTER the forced `target` prefix contribute to conditional
 * confidence (or when a single token spans `target` + extension, we normalize against
 * top_logprobs matching `target`), so finished words that hit an immediate boundary
 * return `null` cleanly instead of hallucinating filler.
 */
export function parseHealedWordCompletion(params: {
    readonly content: string;
    readonly target: string;
    readonly prefix: string;
    readonly probs: readonly LlamaProbStep[];
}): { readonly suffix: string; readonly confidence: number } | null {
    const { content, target, prefix, probs } = params;
    if (!content.startsWith(target)) return null;

    const rest = content.slice(target.length);
    let suffix = '';
    let hitBoundary = false;
    for (const ch of rest) {
        if (WORD_CHAR_RE.test(ch)) {
            suffix += ch;
        } else {
            hitBoundary = true;
            break;
        }
    }
    if (!hitBoundary || !suffix || suffix.length > MAX_WORD_CHARS || !WORD_ONLY_RE.test(suffix)) {
        return null;
    }

    // Require at least 2 letters in the completed word to avoid noisy 1-letter completions
    const fullWord = prefix + suffix;
    if (fullWord.length < 3) return null;

    let condLogP = 0;
    let scoredSteps = 0;
    let covered = 0;
    const wordEnd = target.length + suffix.length;

    for (const step of probs) {
        const tok = step.token ?? '';
        if (!tok) break;
        const startPos = covered;
        const endPos = covered + tok.length;
        covered = endPos;

        if (endPos <= target.length) {
            // Still spelling the forced prefix target — do not penalize with P(target | before).
            continue;
        }

        const lp = typeof step.logprob === 'number' && Number.isFinite(step.logprob) ? step.logprob : -10;
        if (startPos < target.length && endPos > target.length) {
            // Single BPE token bridged across the prefix boundary (e.g. " superm" -> " supermarkt" or " " -> " Dank").
            // Normalize over all top_logprobs sharing the remaining prefix piece!
            const neededPrefix = target.slice(startPos);
            const tops = Array.isArray(step.top_logprobs) ? step.top_logprobs : [];
            const matching = tops
                .filter((t) => typeof t.token === 'string' && typeof t.logprob === 'number' && t.token.startsWith(neededPrefix))
                .map((t) => t.logprob!);
            if (matching.length > 0) {
                const all = matching.includes(lp) ? matching : [...matching, lp];
                // Include a single unseen-competitor mass at the tail of top_logprobs so a lone
                // low-probability match in top-K never inflates to confidence=1.0 via lp - lp = 0.
                const topLps = tops.filter((t) => typeof t.logprob === 'number').map((t) => t.logprob!);
                const tailLp = topLps.length > 0 ? Math.max(-4.5, Math.min(...topLps)) : -4.5;
                const denom = [...all, tailLp];
                const mx = Math.max(...denom);
                const z = mx + Math.log(denom.reduce((acc, v) => acc + Math.exp(v - mx), 0));
                condLogP += Math.min(0, lp - z);
            } else if (prefix.length === 0 || startPos > 0) {
                // After-space or already inside the word: never fabricate an artificial confidence floor
                // for low-probability continuations (prevents hallucinations from beating confident n-grams).
                condLogP += Math.min(0, lp);
            } else {
                // First token bridged the whole word across `" " + prefix` while top-K held other words:
                // scale proportionally by prefix specificity, capped below a 100%-confident WASM score.
                const prefixLetters = target.trim().length;
                const boost = prefixLetters >= 2 && lp >= -5.5 ? Math.min(10, 2 ** prefixLetters) : 1;
                const estP = Math.min(0.38, Math.exp(lp) * boost);
                condLogP += Math.log(Math.max(1e-6, estP));
            }
            scoredSteps += 1;
        } else {
            // Pure post-prefix continuation token: logprob is already directly P(tok | before + target + prev).
            condLogP += Math.min(0, lp);
            scoredSteps += 1;
        }

        if (endPos >= wordEnd) break;
    }

    const confidence = scoredSteps > 0 ? Math.max(0, Math.min(1, Math.exp(condLogP))) : 0;
    const minConf = prefix.length === 0 ? AFTER_SPACE_MIN_CONFIDENCE : MID_WORD_MIN_CONFIDENCE;
    if (confidence < minConf) {
        return null;
    }
    return { suffix, confidence: Number(confidence.toFixed(4)) };
}

function buildChatHead(messages: readonly MessageRecord[]): string {
    const recent = messages
        .filter(
            (m) =>
                m &&
                m.kind === 'regular' &&
                (m.direction === 'inbound' || m.direction === 'outbound') &&
                typeof m.text === 'string' &&
                m.text.trim().length > 0,
        )
        .slice(-4);

    const lines = ['Privater Chat (Deutsch/Englisch):'];
    for (const m of recent) {
        const speaker = m.direction === 'outbound' ? 'Ich' : 'Partner';
        const clean = (m.text ?? '').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_MSG_CHARS);
        lines.push(`${speaker}: ${clean}`);
    }
    lines.push('Ich:');
    return lines.join('\n');
}

/**
 * Local loopback single-word completion client backed by a tiny BASE language model
 * (e.g. Qwen3-0.6B-Base on llama-server). Implements token-healed single-word
 * completion with calibrated confidence gating (zero role inversion, silent when unsure).
 */
export class BaseWordPredictService {
    private readonly _baseUrl: string;
    private readonly _timeoutMs: number;
    private readonly _logger: Pick<Console, 'info' | 'warn' | 'error'>;
    private readonly _agent: Agent;

    private _cachedModel: string | null = null;
    private _cachedHealthy = false;
    private _healthCheckedAt = 0;
    private _failures = 0;
    private _openUntil = 0;
    private _halfOpenProbeInFlight = false;
    private _activeJob: { readonly ctrl: AbortController; preempted: boolean } | null = null;

    constructor(options: BaseWordPredictOptions = {}) {
        const rawUrl = options.baseUrl ?? process.env.DREIMAL_PREDICT_BASE_URL ?? process.env.THREEMA_PREDICT_LLM_URL ?? DEFAULT_BASE_URL;
        this._baseUrl = assertLoopbackUrl(rawUrl);
        this._timeoutMs = Math.max(250, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        this._logger = options.logger ?? console;
        this._agent = new Agent({
            connections: 2,
            keepAliveTimeout: 60_000,
            connectTimeout: this._timeoutMs,
            headersTimeout: this._timeoutMs,
            bodyTimeout: this._timeoutMs,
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

    close(): void {
        if (this._activeJob) {
            this._activeJob.preempted = true;
            this._activeJob.ctrl.abort();
            this._activeJob = null;
        }
        void this._agent.close().catch(() => undefined);
    }

    async getStatus(): Promise<BaseWordPredictStatus> {
        const now = Date.now();
        const circuit = this._circuitState(now);
        if (now - this._healthCheckedAt > HEALTH_CACHE_MS) {
            this._healthCheckedAt = now;
            try {
                const ctrl = new AbortController();
                const t = setTimeout(() => ctrl.abort(), 600);
                try {
                    const res = await undiciFetch(`${this._baseUrl}/v1/models`, {
                        signal: ctrl.signal,
                        dispatcher: this._agent,
                    });
                    if (res.ok) {
                        const data = (await res.json()) as { data?: Array<{ id?: string }> };
                        const id = data?.data?.[0]?.id ?? null;
                        this._cachedModel = id;
                        this._cachedHealthy = Boolean(id);
                    } else {
                        this._cachedHealthy = false;
                    }
                } finally {
                    clearTimeout(t);
                }
            } catch {
                this._cachedHealthy = false;
            }
        }
        return {
            available: this._cachedHealthy && circuit !== 'open',
            model: this._cachedModel,
            circuit,
        };
    }

    async completeWord(params: {
        readonly messages: readonly MessageRecord[];
        readonly before: string;
        readonly prefix: string;
        readonly signal?: AbortSignal;
    }): Promise<BaseWordResult | null> {
        const circuit = this._circuitState();
        if (circuit === 'open') return null;
        if (circuit === 'half-open') {
            if (this._halfOpenProbeInFlight) return null;
            this._halfOpenProbeInFlight = true;
        }

        const before = params.before.slice(-260);
        const prefix = params.prefix.slice(0, MAX_WORD_CHARS);
        if (prefix.length === 0 && !before.trim()) {
            this._halfOpenProbeInFlight = false;
            return null;
        }

        // Always keep the space after "Ich:" in the healable tail so the very first word
        // of a message gets proper BPE leading-space token healing (" Super", not " " + "Super").
        const { promptTail, target } = splitWordHeal(` ${before}`, prefix);
        if (!target) {
            this._halfOpenProbeInFlight = false;
            return null;
        }

        if (params.signal?.aborted) {
            this._halfOpenProbeInFlight = false;
            return null;
        }

        // Single-flight preemption: llama-server runs --parallel 1, so any stale in-flight
        // word request must be cancelled immediately when a newer keystroke arrives.
        if (this._activeJob) {
            this._activeJob.preempted = true;
            this._activeJob.ctrl.abort();
            this._activeJob = null;
        }

        const head = buildChatHead(params.messages);
        const grammar = buildSingleWordGrammar(target, prefix.length === 0);
        const nPredict = Math.min(16, Math.max(6, Math.ceil(target.length / 2) + 5));

        const t0 = performance.now();
        const ctrl = new AbortController();
        const job = { ctrl, preempted: false };
        this._activeJob = job;
        const onOuterAbort = () => ctrl.abort();
        params.signal?.addEventListener('abort', onOuterAbort, { once: true });
        const timer = setTimeout(() => ctrl.abort(), this._timeoutMs);

        try {
            const res = await undiciFetch(`${this._baseUrl}/completion`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    prompt: head + promptTail,
                    grammar,
                    n_predict: nPredict,
                    n_probs: 20,
                    temperature: 0,
                    cache_prompt: true,
                    stream: true,
                }),
                signal: ctrl.signal,
                dispatcher: this._agent,
            });
            if (job.preempted || params.signal?.aborted) {
                if (this._activeJob === job) this._halfOpenProbeInFlight = false;
                return null;
            }
            if (!res.ok) {
                this._recordFailure();
                return null;
            }
            let content = '';
            const probs: LlamaProbStep[] = [];
            let modelName: string | undefined;
            const ct = res.headers.get('content-type') ?? '';
            if (ct.includes('text/event-stream') && res.body) {
                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buf = '';
                try {
                    while (true) {
                        const { value, done } = await reader.read();
                        if (done) break;
                        buf += decoder.decode(value, { stream: true });
                        let idx = buf.indexOf('\n');
                        while (idx !== -1) {
                            const line = buf.slice(0, idx).trim();
                            buf = buf.slice(idx + 1);
                            if (line.startsWith('data:')) {
                                const payload = line.slice(5).trim();
                                if (payload && payload !== '[DONE]') {
                                    try {
                                        const frame = JSON.parse(payload) as {
                                            content?: string;
                                            model?: string;
                                            stop?: boolean;
                                            completion_probabilities?: LlamaProbStep[];
                                        };
                                        if (typeof frame.content === 'string') content += frame.content;
                                        if (Array.isArray(frame.completion_probabilities)) {
                                            probs.push(...frame.completion_probabilities);
                                        }
                                        if (typeof frame.model === 'string' && frame.model) {
                                            modelName = frame.model;
                                        }
                                    } catch {
                                        // Ignore malformed SSE fragment
                                    }
                                }
                            }
                            idx = buf.indexOf('\n');
                        }
                    }
                } finally {
                    reader.releaseLock();
                }
            } else {
                const data = (await res.json()) as {
                    content?: string;
                    model?: string;
                    completion_probabilities?: LlamaProbStep[];
                };
                if (typeof data.content === 'string') content = data.content;
                if (Array.isArray(data.completion_probabilities)) probs.push(...data.completion_probabilities);
                if (typeof data.model === 'string' && data.model) modelName = data.model;
            }
            if (job.preempted || params.signal?.aborted) {
                if (this._activeJob === job) this._halfOpenProbeInFlight = false;
                return null;
            }
            this._recordSuccess();
            this._cachedHealthy = true;
            if (modelName) {
                this._cachedModel = modelName;
            }
            const parsed = parseHealedWordCompletion({
                content,
                target,
                prefix,
                probs,
            });
            if (!parsed) return null;
            return {
                suffix: parsed.suffix,
                confidence: parsed.confidence,
                model: this._cachedModel ?? 'local-base',
                latencyMs: Math.round(performance.now() - t0),
            };
        } catch (err) {
            if (job.preempted || params.signal?.aborted) {
                // Client disconnect or newer-keystroke preemption is normal — never trip the circuit.
                if (this._activeJob === job) this._halfOpenProbeInFlight = false;
            } else {
                this._recordFailure();
                this._logger.warn(`[base-word-predict] error: ${String((err as Error)?.message ?? err)}`);
            }
            return null;
        } finally {
            clearTimeout(timer);
            params.signal?.removeEventListener('abort', onOuterAbort);
            if (this._activeJob === job) {
                this._activeJob = null;
            }
        }
    }
}
