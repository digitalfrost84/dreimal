/**
 * Resilient, fail-closed WebGUI session boot & login helper.
 *
 * Key invariants:
 *   1. Fail-closed: only HTTP 200 with valid JSON `{ authenticated: true }` may enter the app.
 *   2. No false logout on outages: only HTTP 401 with valid JSON `{ authenticated: false }`
 *      automatically transitions to `#login-view` and wipes local caches. All 5xx, 408, 429,
 *      network errors, timeouts, and non-JSON proxy/captive-portal responses stay in `reconnecting`.
 *   3. Single in-flight probe + monotonic epoch fencing: stale probe responses from an earlier
 *      epoch can never overwrite a newer login, logout, or manual breakglass decision.
 *   4. Bounded retries: explicit per-attempt timeout (5 s) + capped exponential backoff with jitter
 *      [500 ms .. 15 000 ms], plus zero-delay retry on online/visibility/manual click.
 */

export const PROBE_TIMEOUT_MS = 5000;
export const LOGIN_TIMEOUT_MS = 8000;
export const BACKOFF_BASE_MS = 500;
export const BACKOFF_CAP_MS = 15000;
export const BOOT_REVEAL_DELAY_MS = 300;

/**
 * Computes bounded exponential backoff with ±20% jitter, clamped to [baseMs, capMs].
 *
 * @param {number} attempt 0-based retry attempt index
 * @param {{ baseMs?: number, capMs?: number, random?: () => number }} [opts]
 * @returns {number} delay in milliseconds
 */
export function computeRetryDelayMs(attempt, opts = {}) {
  const baseMs = Number.isFinite(opts.baseMs) && opts.baseMs > 0 ? opts.baseMs : BACKOFF_BASE_MS;
  const capMs = Number.isFinite(opts.capMs) && opts.capMs >= baseMs ? opts.capMs : BACKOFF_CAP_MS;
  const rand = typeof opts.random === 'function' ? opts.random : Math.random;

  const safeAttempt = Math.max(0, Math.min(20, Math.floor(Number(attempt) || 0)));
  const raw = Math.min(capMs, baseMs * (2 ** safeAttempt));
  const u = Math.max(0, Math.min(1, Number(rand()) || 0));
  const jittered = Math.round(raw * (0.8 + 0.4 * u));
  return Math.max(baseMs, Math.min(capMs, jittered));
}

/**
 * Classifies a completed GET /auth/session response.
 *
 * @param {{ status: number }} res
 * @param {unknown} parsedBody parsed JSON object, or null when body is not valid JSON
 * @returns {{ kind: 'authenticated', displayName: string, profile?: string, scope?: string }
 *         | { kind: 'unauthenticated' }
 *         | { kind: 'transient', reason: string, status: number }}
 */
export function classifySessionResponse(res, parsedBody) {
  const status = Number(res?.status) || 0;
  const isObj = Boolean(parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody));

  if (status === 200 && isObj && parsedBody.authenticated === true) {
    return {
      kind: 'authenticated',
      displayName: typeof parsedBody.displayName === 'string' && parsedBody.displayName ? parsedBody.displayName : 'Threema',
      profile: typeof parsedBody.profile === 'string' ? parsedBody.profile : undefined,
      scope: typeof parsedBody.scope === 'string' ? parsedBody.scope : undefined,
    };
  }

  if (status === 401 && isObj && parsedBody.authenticated === false) {
    return { kind: 'unauthenticated' };
  }

  if (status === 200) {
    return { kind: 'transient', reason: 'unexpected_200_payload', status };
  }
  if (status === 401) {
    return { kind: 'transient', reason: 'unexpected_401_payload', status };
  }
  if (status >= 500) {
    return { kind: 'transient', reason: `http_${status}`, status };
  }
  if (status === 408 || status === 429) {
    return { kind: 'transient', reason: `http_${status}`, status };
  }
  return { kind: 'transient', reason: status > 0 ? `http_${status}` : 'invalid_status', status };
}

/**
 * Classifies a completed POST /auth/login response.
 *
 * @param {{ status: number }} res
 * @param {unknown} parsedBody
 * @returns {{ kind: 'authenticated', displayName: string }
 *         | { kind: 'invalid_token', message: string }
 *         | { kind: 'transient', reason: string, message: string }}
 */
export function classifyLoginResponse(res, parsedBody) {
  const status = Number(res?.status) || 0;
  const isObj = Boolean(parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody));

  if (status === 200 && isObj && parsedBody.authenticated === true) {
    return {
      kind: 'authenticated',
      displayName: typeof parsedBody.displayName === 'string' && parsedBody.displayName ? parsedBody.displayName : 'Threema',
    };
  }

  if (status === 401 && isObj && parsedBody.error) {
    return {
      kind: 'invalid_token',
      message: 'Ungültiges WebGUI-Token.',
    };
  }

  return {
    kind: 'transient',
    reason: status > 0 ? `http_${status}` : 'network_error',
    message: 'Server gerade nicht erreichbar — bitte gleich erneut versuchen.',
  };
}

/**
 * Safely parses a Fetch Response as JSON without throwing on HTML/empty/corrupt payloads.
 * Requires a JSON content-type when headers are present so HTML proxy pages are rejected early.
 */
async function readJsonSafe(res) {
  try {
    const ct = res?.headers?.get?.('content-type') ?? '';
    if (ct && !ct.toLowerCase().includes('json')) {
      return null;
    }
    const text = await res.text();
    if (!text) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Executes a single bounded-timeout GET /auth/session probe.
 * Never throws; returns a classified outcome or `{ kind: 'aborted' }` if externally cancelled.
 */
export async function probeSessionOnce(opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : PROBE_TIMEOUT_MS;
  const setTimeoutImpl = opts.setTimeoutImpl ?? globalThis.setTimeout;
  const clearTimeoutImpl = opts.clearTimeoutImpl ?? globalThis.clearTimeout;
  const externalSignal = opts.signal ?? null;

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      return { kind: 'aborted' };
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timerId = setTimeoutImpl(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const res = await fetchImpl('/auth/session', {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    });
    const body = await readJsonSafe(res);
    return classifySessionResponse(res, body);
  } catch (err) {
    if (externalSignal?.aborted && !timedOut) {
      return { kind: 'aborted' };
    }
    if (timedOut || err?.name === 'AbortError') {
      return { kind: 'transient', reason: 'timeout', status: 0 };
    }
    return { kind: 'transient', reason: 'network_error', status: 0 };
  } finally {
    clearTimeoutImpl(timerId);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Submits a WebGUI token to POST /auth/login with explicit timeout and fault classification.
 * Never throws; distinguishes invalid token (401) from transient server/network outages.
 */
export async function submitLoginToken(token, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : LOGIN_TIMEOUT_MS;
  const setTimeoutImpl = opts.setTimeoutImpl ?? globalThis.setTimeout;
  const clearTimeoutImpl = opts.clearTimeoutImpl ?? globalThis.clearTimeout;

  const controller = new AbortController();
  let timedOut = false;
  const timerId = setTimeoutImpl(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const res = await fetchImpl('/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: controller.signal,
    });
    const body = await readJsonSafe(res);
    return classifyLoginResponse(res, body);
  } catch (err) {
    const reason = timedOut || err?.name === 'AbortError' ? 'timeout' : 'network_error';
    return {
      kind: 'transient',
      reason,
      message:
        reason === 'timeout'
          ? 'Zeitüberschreitung beim Anmelden — bitte erneut versuchen.'
          : 'Server gerade nicht erreichbar — bitte gleich erneut versuchen.',
    };
  } finally {
    clearTimeoutImpl(timerId);
  }
}

/**
 * Formats a concise human-readable German detail line for transient boot failures.
 */
export function describeTransientReason(reason) {
  if (!reason) return 'Verbindung wird automatisch wiederhergestellt…';
  if (reason === 'timeout') return 'Zeitüberschreitung — Server antwortet noch nicht.';
  if (reason === 'network_error') return 'Keine Verbindung zum Server (Netzwerk oder VPN wird aufgebaut).';
  if (reason === 'http_502' || reason === 'http_503' || reason === 'http_504') {
    return 'Server startet gerade neu oder ist kurz nicht erreichbar.';
  }
  if (reason === 'unexpected_200_payload' || reason === 'unexpected_401_payload') {
    return 'Unerwartete Antwort vom Proxy oder Netzwerk — automatischer Neuversuch…';
  }
  return 'Server vorübergehend nicht erreichbar — automatischer Neuversuch…';
}

/**
 * Creates the 4-state WebGUI session boot controller.
 *
 * States (`phase`):
 *   - 'booting':         initial /auth/session check in flight (hidden for first 300 ms)
 *   - 'reconnecting':    transient outage detected; showing #boot-view with backoff retries
 *   - 'authenticated':   server confirmed session; #app-view owns the screen
 *   - 'unauthenticated': server returned 401 or user chose breakglass; #login-view owns screen
 */
export function createSessionBootController(options) {
  const {
    onAuthenticated,
    onUnauthenticated,
    onBootViewChange,
    fetchImpl = globalThis.fetch,
    setTimeoutImpl = globalThis.setTimeout,
    clearTimeoutImpl = globalThis.clearTimeout,
    randomImpl = Math.random,
    probeTimeoutMs = PROBE_TIMEOUT_MS,
    revealDelayMs = BOOT_REVEAL_DELAY_MS,
    backoffBaseMs = BACKOFF_BASE_MS,
    backoffCapMs = BACKOFF_CAP_MS,
  } = options;

  let phase = 'booting';
  let view = 'hidden_boot';
  let epoch = 0;
  let inFlight = false;
  let inFlightController = null;
  let retryTimer = null;
  let revealTimer = null;
  let attempt = 0;
  let lastReason = null;
  let nextRetryMs = null;
  let destroyed = false;

  function clearTimers() {
    if (retryTimer !== null) {
      clearTimeoutImpl(retryTimer);
      retryTimer = null;
    }
    if (revealTimer !== null) {
      clearTimeoutImpl(revealTimer);
      revealTimer = null;
    }
  }

  function abortInFlight() {
    if (inFlightController) {
      try {
        inFlightController.abort();
      } catch {
        // ignore
      }
      inFlightController = null;
    }
    inFlight = false;
  }

  function emitBootView() {
    if (destroyed || typeof onBootViewChange !== 'function') return;
    onBootViewChange({
      phase,
      view,
      visible: view === 'reconnect_card',
      inFlight,
      attempt,
      lastReason,
      nextRetryMs,
    });
  }

  function scheduleNextRetry() {
    if (destroyed || phase !== 'reconnecting' || inFlight) return;
    if (retryTimer !== null) {
      clearTimeoutImpl(retryTimer);
      retryTimer = null;
    }
    const delayMs = computeRetryDelayMs(attempt, {
      baseMs: backoffBaseMs,
      capMs: backoffCapMs,
      random: randomImpl,
    });
    nextRetryMs = delayMs;
    const scheduledEpoch = epoch;
    retryTimer = setTimeoutImpl(() => {
      retryTimer = null;
      if (destroyed || epoch !== scheduledEpoch || phase !== 'reconnecting' || inFlight) {
        return;
      }
      void launchProbe();
    }, delayMs);
    emitBootView();
  }

  async function launchProbe() {
    if (destroyed || inFlight || (phase !== 'booting' && phase !== 'reconnecting')) {
      return;
    }
    if (retryTimer !== null) {
      clearTimeoutImpl(retryTimer);
      retryTimer = null;
    }
    const probeEpoch = epoch;
    const controller = new AbortController();
    inFlight = true;
    inFlightController = controller;
    nextRetryMs = null;
    emitBootView();

    const result = await probeSessionOnce({
      fetchImpl,
      timeoutMs: probeTimeoutMs,
      setTimeoutImpl,
      clearTimeoutImpl,
      signal: controller.signal,
    });

    if (inFlightController === controller) {
      inFlightController = null;
      inFlight = false;
    }

    // Fence stale/cancelled probes from an earlier epoch or terminal state
    if (destroyed || probeEpoch !== epoch || (phase !== 'booting' && phase !== 'reconnecting')) {
      return;
    }
    if (result.kind === 'aborted') {
      return;
    }

    if (result.kind === 'authenticated') {
      clearTimers();
      phase = 'authenticated';
      view = 'app';
      attempt = 0;
      lastReason = null;
      nextRetryMs = null;
      emitBootView();
      await onAuthenticated?.(result);
      return;
    }

    if (result.kind === 'unauthenticated') {
      clearTimers();
      phase = 'unauthenticated';
      view = 'login';
      attempt = 0;
      lastReason = null;
      nextRetryMs = null;
      emitBootView();
      onUnauthenticated?.({ manualEscape: false });
      return;
    }

    // Transient fault: remain fail-closed without wiping cache or showing login
    if (revealTimer !== null) {
      clearTimeoutImpl(revealTimer);
      revealTimer = null;
    }
    phase = 'reconnecting';
    view = 'reconnect_card';
    lastReason = result.reason;
    scheduleNextRetry();
    attempt += 1;
  }

  return {
    start() {
      if (destroyed) return;
      clearTimers();
      abortInFlight();
      epoch += 1;
      phase = 'booting';
      view = 'hidden_boot';
      attempt = 0;
      lastReason = null;
      nextRetryMs = null;

      const startEpoch = epoch;
      revealTimer = setTimeoutImpl(() => {
        revealTimer = null;
        if (destroyed || epoch !== startEpoch || phase !== 'booting') return;
        view = 'reconnect_card';
        emitBootView();
      }, revealDelayMs);

      emitBootView();
      void launchProbe();
    },

    retryNow(opts = {}) {
      if (destroyed || (phase !== 'booting' && phase !== 'reconnecting')) {
        return;
      }
      const { resetBackoff = true, abortInFlight: shouldAbort = false } = opts;
      if (resetBackoff) {
        attempt = 0;
      }
      if (inFlight) {
        if (!shouldAbort) return;
        epoch += 1;
        abortInFlight();
      }
      clearTimers();
      if (phase === 'booting') {
        view = 'reconnect_card';
      }
      void launchProbe();
    },

    escapeToLogin() {
      if (destroyed || (phase !== 'booting' && phase !== 'reconnecting')) {
        return;
      }
      epoch += 1;
      clearTimers();
      abortInFlight();
      phase = 'unauthenticated';
      view = 'login';
      attempt = 0;
      lastReason = null;
      nextRetryMs = null;
      emitBootView();
      onUnauthenticated?.({ manualEscape: true });
    },

    markAuthenticated() {
      if (destroyed) return;
      epoch += 1;
      clearTimers();
      abortInFlight();
      phase = 'authenticated';
      view = 'app';
      attempt = 0;
      lastReason = null;
      nextRetryMs = null;
      emitBootView();
    },

    markUnauthenticated() {
      if (destroyed) return;
      epoch += 1;
      clearTimers();
      abortInFlight();
      phase = 'unauthenticated';
      view = 'login';
      attempt = 0;
      lastReason = null;
      nextRetryMs = null;
      emitBootView();
    },

    getState() {
      return {
        phase,
        view,
        inFlight,
        epoch,
        attempt,
        lastReason,
        nextRetryMs,
      };
    },

    destroy() {
      destroyed = true;
      epoch += 1;
      clearTimers();
      abortInFlight();
    },
  };
}
