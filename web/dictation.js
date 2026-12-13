/**
 * WebGUI Dictation Controller for Dreimal.
 *
 * Encapsulates:
 *  - Narrow Trusted Types policy (`threema-worklet`) for `/dictation-worklet.js`
 *  - Off-main-thread AudioWorklet capture (+ ScriptProcessor fallback) -> 16 kHz PCM16 binary WS frames
 *  - Live preview with steady-preview retention across Stop -> lossless early Drain
 *  - Strict chatId binding (prevents cross-chat transcript delivery):
 *    switching chats mid-recording or mid-drain never leaks text into another chat.
 *  - Background listening (recording stays latched on window blur / tab switch until Stop or Esc)
 */

const WORKLET_URL = '/dictation-worklet.js?v=11';
const TARGET_SAMPLE_RATE = 16000;
const FALLBACK_CHUNK_SAMPLES = 1600;
const PREF_PROVIDER_KEY = 'threema.dictation.provider';
const PREF_LANGUAGE_KEY = 'threema.dictation.language';
const PREF_CLEANUP_KEY = 'threema.dictation.cleanup';

const workletUrlPolicy = window.trustedTypes?.createPolicy('threema-worklet', {
  createScriptURL(url) {
    if (url === '/dictation-worklet.js' || /^\/dictation-worklet\.js\?v=[a-zA-Z0-9._-]+$/.test(url)) {
      return url;
    }
    throw new TypeError(`Blocked untrusted audio worklet URL: ${url}`);
  },
});

export function spliceTranscript(selection, transcript) {
  const spoken = String(transcript || '').trim();
  const value = String(selection.value || '');
  const start = Math.max(0, Math.min(selection.start, value.length));
  const end = Math.max(start, Math.min(selection.end, value.length));
  if (!spoken) {
    return { value, caret: end };
  }
  const before = value.slice(0, start);
  const after = value.slice(end);
  const leadingSpace = before && !/\s$/.test(before) && !/^\s|^[,.;:!?)]/.test(spoken) ? ' ' : '';
  const trailingSpace = after && !/^\s|^[,.;:!?)]/.test(after) && !/[\s([{]$/.test(spoken) ? ' ' : '';
  const inserted = `${leadingSpace}${spoken}${trailingSpace}`;
  return {
    value: `${before}${inserted}${after}`,
    caret: before.length + inserted.length,
  };
}

function describeMicError(err) {
  if (err && typeof err === 'object' && 'name' in err) {
    switch (err.name) {
      case 'NotAllowedError':
      case 'PermissionDeniedError':
        return 'Mikrofonzugriff wurde verweigert. Bitte im Browser für diese Seite erlauben.';
      case 'NotFoundError':
      case 'DevicesNotFoundError':
        return 'Kein Mikrofon gefunden.';
      case 'NotReadableError':
      case 'TrackStartError':
        return 'Mikrofon wird bereits von einer anderen App blockiert.';
      case 'SecurityError':
        return 'Mikrofon benötigt eine HTTPS-Verbindung (oder localhost).';
      default:
        break;
    }
  }
  return err instanceof Error ? err.message : 'Mikrofon konnte nicht gestartet werden.';
}

function resampleFloatToPcm16(samples, inputRate) {
  if (Math.abs(inputRate - TARGET_SAMPLE_RATE) < 1) {
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const c = Math.max(-1, Math.min(1, samples[i]));
      out[i] = c < 0 ? Math.round(c * 0x8000) : Math.round(c * 0x7fff);
    }
    return out;
  }
  const ratio = inputRate / TARGET_SAMPLE_RATE;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[idx] ?? 0;
    const s1 = samples[Math.min(idx + 1, samples.length - 1)] ?? s0;
    const c = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
    out[i] = c < 0 ? Math.round(c * 0x8000) : Math.round(c * 0x7fff);
  }
  return out;
}

export class DictationController {
  constructor(callbacks) {
    this._cb = callbacks;
    this._status = {
      enabled: false,
      defaultProvider: null,
      defaultLanguage: 'auto',
      providers: [],
    };
    this._phase = 'idle'; // 'idle' | 'connecting' | 'recording' | 'draining'
    this._level = 0;
    this._error = '';
    this._session = null;
    this._providerPref = this._readPref(PREF_PROVIDER_KEY, 'auto');
    this._languagePref = this._readPref(PREF_LANGUAGE_KEY, 'auto');
    this._cleanupPref = this._readPref(PREF_CLEANUP_KEY, 'clean') === 'verbatim' ? 'verbatim' : 'clean';
  }

  get phase() {
    return this._phase;
  }

  get active() {
    return this._phase !== 'idle';
  }

  get recording() {
    return this._phase === 'connecting' || this._phase === 'recording';
  }

  get status() {
    return this._status;
  }

  get level() {
    return this._level;
  }

  get error() {
    return this._error;
  }

  get preferredProvider() {
    return this._providerPref;
  }

  get preferredLanguage() {
    return this._languagePref;
  }

  get preferredCleanup() {
    return this._cleanupPref;
  }

  setPreferredProvider(id) {
    this._providerPref = id || 'auto';
    this._writePref(PREF_PROVIDER_KEY, this._providerPref);
    this._notifyState();
  }

  setPreferredLanguage(lang) {
    this._languagePref = lang || 'auto';
    this._writePref(PREF_LANGUAGE_KEY, this._languagePref);
    this._notifyState();
  }

  setPreferredCleanup(mode) {
    this._cleanupPref = mode === 'verbatim' ? 'verbatim' : 'clean';
    this._writePref(PREF_CLEANUP_KEY, this._cleanupPref);
    this._notifyState();
  }

  async refreshStatus(apiFetch) {
    try {
      const res = await apiFetch('/v1/dictation/status');
      if (!res.ok) {
        this._status = { enabled: false, defaultProvider: null, defaultLanguage: 'auto', providers: [] };
      } else {
        this._status = await res.json();
      }
    } catch {
      this._status = { enabled: false, defaultProvider: null, defaultLanguage: 'auto', providers: [] };
    }
    this._notifyState();
    return this._status;
  }

  clearError() {
    if (this._error) {
      this._error = '';
      this._notifyState();
    }
  }

  async toggle(target) {
    if (this._phase === 'connecting' || this._phase === 'recording') {
      return this.stop();
    }
    if (this._phase === 'draining') {
      return false;
    }
    return this.start(target);
  }

  async start(target) {
    if (this._phase !== 'idle') return false;
    if (!target || !target.chatId) return false;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      this._setError('Dieser Browser unterstützt keine Mikrofonaufnahme (HTTPS erforderlich).');
      return false;
    }

    this._error = '';
    this._level = 0;

    const session = {
      chatId: target.chatId,
      baseSelection: {
        value: String(target.value ?? ''),
        start: typeof target.selectionStart === 'number' ? target.selectionStart : String(target.value ?? '').length,
        end: typeof target.selectionEnd === 'number' ? target.selectionEnd : String(target.value ?? '').length,
      },
      finals: [],
      partial: '',
      ws: null,
      stream: null,
      audioCtx: null,
      sourceNode: null,
      workletNode: null,
      scriptNode: null,
      sinkNode: null,
      settled: false,
      stopPromise: null,
      resolveStop: null,
    };

    this._session = session;
    this._setPhase('connecting');

    try {
      // Request microphone directly inside the user-gesture turn so browsers allow permission prompt.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (this._session !== session || session.settled) {
        this._stopStream(stream);
        return false;
      }
      session.stream = stream;

      // Track mic hardware disconnect cleanly.
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => {
          if (this._session === session && this._phase === 'recording') {
            void this.stop();
          }
        });
      }

      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${location.host}/v1/dictation`);
      ws.binaryType = 'arraybuffer';
      session.ws = ws;

      ws.addEventListener('open', () => {
        if (this._session !== session || session.settled) {
          ws.close(1000, 'cancelled');
          return;
        }
        const provider = this._providerPref && this._providerPref !== 'auto' ? this._providerPref : undefined;
        const language = this._languagePref && this._languagePref !== 'auto' ? this._languagePref : undefined;
        const cleanup = this._cleanupPref === 'verbatim' ? 'verbatim' : 'clean';
        ws.send(
          JSON.stringify({
            type: 'start',
            chatId: session.chatId,
            cleanup,
            ...(provider ? { provider } : {}),
            ...(language ? { language } : {}),
          }),
        );
      });

      ws.addEventListener('message', (ev) => {
        if (this._session !== session || session.settled) return;
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        this._handleServerMessage(session, msg);
      });

      ws.addEventListener('error', () => {
        if (this._session !== session || session.settled) return;
        this._failSession(session, 'Verbindung zum Spracherkennungs-Relay fehlgeschlagen.', true);
      });

      ws.addEventListener('close', () => {
        if (this._session !== session || session.settled) return;
        if (this._phase === 'draining') {
          this._commitAndFinish(session);
        } else if (this._phase === 'recording') {
          this._failSession(session, 'Spracherkennung wurde unerwartet unterbrochen.', true);
        } else if (this._phase === 'connecting') {
          this._failSession(session, 'Spracherkennung konnte nicht verbunden werden.', false);
        }
      });

      return true;
    } catch (err) {
      if (this._session === session) {
        this._teardownAudio(session);
        this._session = null;
        this._setPhase('idle');
        this._setError(describeMicError(err));
      }
      return false;
    }
  }

  /**
   * Stops microphone capture immediately while keeping the preview painted and waiting
   * for lossless final drain from the provider (typically <400ms on ElevenLabs).
   */
  stop() {
    const session = this._session;
    if (!session || session.settled) return Promise.resolve(false);
    if (this._phase === 'draining' && session.stopPromise) {
      return session.stopPromise;
    }

    if (this._phase === 'connecting') {
      this.cancel();
      return Promise.resolve(false);
    }

    this._setPhase('draining');
    this._level = 0;

    session.stopPromise = new Promise((resolve) => {
      session.resolveStop = resolve;
    });

    // Flush the last partial worklet buffer before stopping capture and sending WS stop.
    this._flushAndStopAudio(session).finally(() => {
      if (this._session !== session || session.settled) return;
      if (session.ws && session.ws.readyState === WebSocket.OPEN) {
        try {
          session.ws.send(JSON.stringify({ type: 'stop' }));
        } catch {
          this._commitAndFinish(session);
        }
      } else {
        this._commitAndFinish(session);
      }
    });

    return session.stopPromise;
  }

  /** Cancels immediately, drops microphone & WS, and restores the original draft text. */
  cancel() {
    const session = this._session;
    if (!session) {
      this._setPhase('idle');
      return;
    }
    session.settled = true;
    this._session = null;
    this._level = 0;

    this._teardownAudio(session);
    if (session.ws) {
      try {
        if (session.ws.readyState === WebSocket.OPEN) {
          session.ws.send(JSON.stringify({ type: 'cancel' }));
        }
        session.ws.close(1000, 'cancelled');
      } catch {
        // ignore
      }
      session.ws = null;
    }

    this._cb.onCancel?.(session.chatId, session.baseSelection);
    if (session.resolveStop) {
      session.resolveStop(false);
      session.resolveStop = null;
    }
    this._setPhase('idle');
  }

  _handleServerMessage(session, msg) {
    switch (msg.type) {
      case 'ready':
        if (this._phase !== 'connecting') return;
        this._startAudioPipeline(session).then(
          () => {
            if (this._session === session && !session.settled && this._phase === 'connecting') {
              this._setPhase('recording');
            }
          },
          (err) => {
            this._failSession(session, describeMicError(err), false);
          },
        );
        return;

      case 'partial':
        if (typeof msg.text === 'string') {
          session.partial = msg.text.trim();
          this._emitPreview(session);
        }
        return;

      case 'transcript':
        if (typeof msg.text === 'string') {
          const t = msg.text.trim();
          if (t) {
            session.finals.push(t);
          }
          session.partial = '';
          this._emitPreview(session);
        }
        return;

      case 'error': {
        const message = typeof msg.message === 'string' && msg.message ? msg.message : 'Fehler bei der Spracherkennung.';
        this._failSession(session, message, msg.preservesText === true);
        return;
      }

      case 'closed':
        this._commitAndFinish(session);
        return;

      default:
        return;
    }
  }

  async _startAudioPipeline(session) {
    if (!session.stream) {
      throw new Error('Mikrofon-Stream nicht verfügbar.');
    }
    let audioCtx;
    try {
      audioCtx = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE });
    } catch {
      audioCtx = new AudioContext();
    }
    session.audioCtx = audioCtx;
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    const source = audioCtx.createMediaStreamSource(session.stream);
    session.sourceNode = source;
    const sink = audioCtx.createGain();
    sink.gain.value = 0;
    sink.connect(audioCtx.destination);
    session.sinkNode = sink;

    if (audioCtx.audioWorklet && typeof AudioWorkletNode === 'function') {
      const moduleUrl = workletUrlPolicy ? workletUrlPolicy.createScriptURL(WORKLET_URL) : WORKLET_URL;
      await audioCtx.audioWorklet.addModule(moduleUrl);
      if (this._session !== session || session.settled) return;

      const worklet = new AudioWorkletNode(audioCtx, 'threema-pcm16-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
      });
      worklet.port.onmessage = (ev) => {
        if (this._session !== session || session.settled) return;
        const data = ev.data;
        if (!data) return;
        if (data.type === 'chunk' && data.pcm16 instanceof ArrayBuffer) {
          if (session.ws && session.ws.readyState === WebSocket.OPEN && this._phase !== 'idle') {
            session.ws.send(data.pcm16);
          }
          if (typeof data.level === 'number' && this._phase === 'recording') {
            this._level = data.level;
            this._cb.onLevel?.(this._level);
          }
        }
      };
      source.connect(worklet);
      worklet.connect(sink);
      session.workletNode = worklet;
      return;
    }

    // Fallback for browsers without AudioWorklet
    const processor = audioCtx.createScriptProcessor(4096, 1, 1);
    let pending = [];
    let pendingLen = 0;
    processor.onaudioprocess = (ev) => {
      if (this._session !== session || session.settled || this._phase !== 'recording') return;
      const input = ev.inputBuffer.getChannelData(0);
      const pcm = resampleFloatToPcm16(input, audioCtx.sampleRate);
      pending.push(pcm);
      pendingLen += pcm.length;
      let peak = 0;
      for (let i = 0; i < input.length; i++) {
        const a = Math.abs(input[i]);
        if (a > peak) peak = a;
      }
      this._level = Math.min(1, Math.sqrt(peak / 0.25));
      this._cb.onLevel?.(this._level);

      if (pendingLen >= FALLBACK_CHUNK_SAMPLES && session.ws?.readyState === WebSocket.OPEN) {
        const merged = new Int16Array(pendingLen);
        let off = 0;
        for (const chunk of pending) {
          merged.set(chunk, off);
          off += chunk.length;
        }
        pending = [];
        pendingLen = 0;
        session.ws.send(merged.buffer);
      }
    };
    source.connect(processor);
    processor.connect(sink);
    session.scriptNode = processor;
  }

  _flushAndStopAudio(session) {
    return new Promise((resolve) => {
      if (!session.workletNode) {
        this._teardownAudio(session);
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this._teardownAudio(session);
        resolve();
      };
      const safety = setTimeout(finish, 120);
      const prevHandler = session.workletNode.port.onmessage;
      session.workletNode.port.onmessage = (ev) => {
        prevHandler?.(ev);
        if (ev.data && (ev.data.final || ev.data.type === 'flushed')) {
          clearTimeout(safety);
          finish();
        }
      };
      try {
        session.workletNode.port.postMessage({ type: 'flush' });
      } catch {
        clearTimeout(safety);
        finish();
      }
    });
  }

  _teardownAudio(session) {
    if (session.workletNode) {
      try {
        session.workletNode.port.onmessage = null;
        session.workletNode.disconnect();
      } catch {
        // ignore
      }
      session.workletNode = null;
    }
    if (session.scriptNode) {
      try {
        session.scriptNode.onaudioprocess = null;
        session.scriptNode.disconnect();
      } catch {
        // ignore
      }
      session.scriptNode = null;
    }
    if (session.sourceNode) {
      try {
        session.sourceNode.disconnect();
      } catch {
        // ignore
      }
      session.sourceNode = null;
    }
    if (session.sinkNode) {
      try {
        session.sinkNode.disconnect();
      } catch {
        // ignore
      }
      session.sinkNode = null;
    }
    if (session.audioCtx) {
      void session.audioCtx.close().catch(() => undefined);
      session.audioCtx = null;
    }
    if (session.stream) {
      this._stopStream(session.stream);
      session.stream = null;
    }
  }

  _stopStream(stream) {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore
      }
    }
  }

  _currentTranscript(session) {
    return [...session.finals, session.partial].filter(Boolean).join(' ').trim();
  }

  _emitPreview(session) {
    const transcript = this._currentTranscript(session);
    const spliced = spliceTranscript(session.baseSelection, transcript);
    this._cb.onPreview?.(session.chatId, spliced.value, spliced.caret, transcript);
  }

  _commitAndFinish(session) {
    if (session.settled) return;
    session.settled = true;
    this._session = null;
    this._level = 0;

    this._teardownAudio(session);
    if (session.ws) {
      try {
        if (session.ws.readyState === WebSocket.OPEN) {
          session.ws.close(1000, 'completed');
        }
      } catch {
        // ignore
      }
      session.ws = null;
    }

    const transcript = this._currentTranscript(session);
    const spliced = spliceTranscript(session.baseSelection, transcript);
    const committed = transcript.length > 0;
    this._cb.onCommit?.(session.chatId, spliced.value, spliced.caret, committed);

    if (session.resolveStop) {
      session.resolveStop(committed);
      session.resolveStop = null;
    }
    this._setPhase('idle');
  }

  _failSession(session, message, preserveText) {
    if (session.settled) return;
    session.settled = true;
    this._session = null;
    this._level = 0;

    this._teardownAudio(session);
    if (session.ws) {
      try {
        session.ws.close(1000, 'error');
      } catch {
        // ignore
      }
      session.ws = null;
    }

    const transcript = this._currentTranscript(session);
    if (preserveText && transcript.length > 0) {
      const spliced = spliceTranscript(session.baseSelection, transcript);
      this._cb.onCommit?.(session.chatId, spliced.value, spliced.caret, true);
    } else {
      this._cb.onCancel?.(session.chatId, session.baseSelection);
    }

    if (session.resolveStop) {
      session.resolveStop(false);
      session.resolveStop = null;
    }
    this._setPhase('idle');
    this._setError(message);
  }

  _setPhase(phase) {
    if (this._phase === phase) return;
    this._phase = phase;
    this._notifyState();
  }

  _setError(msg) {
    this._error = msg;
    this._notifyState();
  }

  _notifyState() {
    this._cb.onStateChange?.({
      phase: this._phase,
      level: this._level,
      error: this._error,
      status: this._status,
      preferredProvider: this._providerPref,
      preferredLanguage: this._languagePref,
      preferredCleanup: this._cleanupPref,
    });
  }

  _readPref(key, fallback) {
    try {
      return localStorage.getItem(key) || fallback;
    } catch {
      return fallback;
    }
  }

  _writePref(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // ignore storage errors in private browsing
    }
  }
}
