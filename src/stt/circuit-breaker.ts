import { performance } from 'node:perf_hooks';

import type { CircuitBreakerState } from './types.ts';

export interface CircuitBreakerOptions {
    /** Consecutive failures required to trip from closed -> open (default: 3). */
    readonly failureThreshold?: number;
    /** Monotonic cooldown before open -> half_open (default: 30_000 ms). */
    readonly cooldownMs?: number;
    /** Injectable monotonic clock in milliseconds (defaults to performance.now). */
    readonly nowMs?: () => number;
}

/**
 * Release-It!-style Closed -> Open -> Half-Open circuit breaker using monotonic time
 * (immune to NTP wall-clock jumps) and single-probe admission in half_open.
 *
 * Circuit-breaker state machine:
 *  - While `open`, `tryAcquire()` refuses immediately without opening upstream sockets.
 *  - After `cooldownMs`, exactly ONE probe is admitted (`half_open`).
 *  - If the caller cancels before the probe settles, `releaseProbe()` frees the slot
 *    without tripping or closing the breaker.
 */
export class ProviderCircuitBreaker {
    private readonly _failureThreshold: number;
    private readonly _cooldownMs: number;
    private readonly _nowMs: () => number;
    private _state: CircuitBreakerState = 'closed';
    private _consecutiveFailures = 0;
    private _openedAtMs = 0;
    private _probeInFlight = false;

    public constructor(options: CircuitBreakerOptions = {}) {
        this._failureThreshold = Math.max(1, options.failureThreshold ?? 3);
        this._cooldownMs = Math.max(100, options.cooldownMs ?? 30_000);
        this._nowMs = options.nowMs ?? (() => performance.now());
    }

    public get state(): CircuitBreakerState {
        this._maybeAdvanceToHalfOpen();
        return this._state;
    }

    public get consecutiveFailures(): number {
        return this._consecutiveFailures;
    }

    /**
     * Attempts to admit a new upstream connect. Returns `{ allowed: true, isProbe }`
     * when permitted, or `{ allowed: false, retryAfterMs }` when open/probing.
     */
    public tryAcquire():
        | { readonly allowed: true; readonly isProbe: boolean }
        | { readonly allowed: false; readonly retryAfterMs: number } {
        this._maybeAdvanceToHalfOpen();

        if (this._state === 'closed') {
            return { allowed: true, isProbe: false };
        }
        if (this._state === 'half_open') {
            if (this._probeInFlight) {
                return { allowed: false, retryAfterMs: 1_000 };
            }
            this._probeInFlight = true;
            return { allowed: true, isProbe: true };
        }
        const elapsed = Math.max(0, this._nowMs() - this._openedAtMs);
        return {
            allowed: false,
            retryAfterMs: Math.max(100, Math.ceil(this._cooldownMs - elapsed)),
        };
    }

    public recordSuccess(): void {
        this._state = 'closed';
        this._consecutiveFailures = 0;
        this._openedAtMs = 0;
        this._probeInFlight = false;
    }

    public recordFailure(): void {
        this._probeInFlight = false;
        if (this._state === 'half_open') {
            this._state = 'open';
            this._openedAtMs = this._nowMs();
            this._consecutiveFailures = this._failureThreshold;
            return;
        }
        this._consecutiveFailures = Math.min(this._failureThreshold, this._consecutiveFailures + 1);
        if (this._consecutiveFailures >= this._failureThreshold) {
            this._state = 'open';
            this._openedAtMs = this._nowMs();
        }
    }

    public releaseProbe(): void {
        this._probeInFlight = false;
    }

    private _maybeAdvanceToHalfOpen(): void {
        if (this._state === 'open' && this._nowMs() - this._openedAtMs >= this._cooldownMs) {
            this._state = 'half_open';
            this._probeInFlight = false;
        }
    }
}
