/**
 * Off-main-thread AudioWorklet processor for Dreimal WebGUI dictation.
 *
 * Resamples arbitrary microphone sample rates (e.g. 48 kHz / 44.1 kHz / 16 kHz)
 * to the canonical 16 kHz mono signed 16-bit little-endian PCM contract (`pcm_s16le`)
 * and emits ~100 ms chunks (1600 samples = 3200 bytes) via zero-copy Transferable buffers.
 */
const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = 1600; // 100 ms @ 16 kHz

class ThreemaPcm16Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Int16Array(CHUNK_SAMPLES);
    this._offset = 0;
    this._ratio = sampleRate / TARGET_SAMPLE_RATE;
    this._srcPhase = 0;
    this._prevSample = 0;
    this._sumSquares = 0;
    this._peak = 0;
    this._levelSamples = 0;
    this._active = true;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (msg && msg.type === 'flush') {
        this._flush(true);
        this._active = false;
      }
    };
  }

  _pushSample(sample) {
    const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
    const abs = clamped < 0 ? -clamped : clamped;
    if (abs > this._peak) this._peak = abs;
    this._sumSquares += clamped * clamped;
    this._levelSamples++;

    this._buffer[this._offset++] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    if (this._offset >= CHUNK_SAMPLES) {
      this._flush(false);
    }
  }

  _flush(final) {
    if (this._offset === 0) {
      if (final) {
        this.port.postMessage({ type: 'flushed' });
      }
      return;
    }
    const out = this._buffer.slice(0, this._offset);
    const rms = this._levelSamples > 0 ? Math.sqrt(this._sumSquares / this._levelSamples) : 0;
    const level = Math.min(1, Math.sqrt(Math.max(0, 0.65 * rms + 0.35 * this._peak) / 0.22));
    this._offset = 0;
    this._sumSquares = 0;
    this._peak = 0;
    this._levelSamples = 0;
    this.port.postMessage(
      { type: 'chunk', pcm16: out.buffer, level: Math.round(level * 100) / 100, final },
      [out.buffer],
    );
  }

  process(inputs) {
    if (!this._active) return false;
    const input = inputs[0];
    const channel = input && input[0];
    if (!channel || channel.length === 0) {
      return true;
    }

    if (Math.abs(this._ratio - 1) < 1e-6) {
      for (let i = 0; i < channel.length; i++) {
        this._pushSample(channel[i]);
      }
      return true;
    }

    // Linear interpolation resampler from native device rate -> 16 kHz mono
    let pos = this._srcPhase;
    const len = channel.length;
    while (pos < len) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx === 0 && pos < 1 && frac > 0 ? this._prevSample : channel[idx];
      const s1 = idx + 1 < len ? channel[idx + 1] : channel[len - 1];
      this._pushSample(s0 + (s1 - s0) * frac);
      pos += this._ratio;
    }
    this._prevSample = channel[len - 1];
    this._srcPhase = pos - len;
    return true;
  }
}

registerProcessor('threema-pcm16-processor', ThreemaPcm16Processor);
