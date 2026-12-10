// Cuts a growing 16 kHz audio stream into windows for Whisper, at quiet moments so words are not split.

export const SAMPLE_RATE = 16000;

export interface Window {
  /** Absolute start time in seconds. */
  start: number;
  samples: Float32Array;
  /** True when the window is too quiet to hold speech (skip the model). */
  silent: boolean;
}

export interface ChunkerOptions {
  minSeconds?: number;
  maxSeconds?: number;
  /** A pause at least this long after minSeconds ends the window early. */
  pauseSeconds?: number;
}

const FRAME = Math.round(SAMPLE_RATE * 0.05); // 50 ms

export function rms(x: Float32Array, from = 0, to = x.length): number {
  let sum = 0;
  const n = Math.max(1, to - from);
  for (let i = from; i < to; i++) sum += x[i] * x[i];
  return Math.sqrt(sum / n);
}

/**
 * Index of the quietest 50 ms frame (its middle) between minS and maxS.
 * Ties go to the later frame so windows stay long.
 */
export function quietestCut(x: Float32Array, minS: number, maxS: number, sr = SAMPLE_RATE): number {
  const lo = Math.round(minS * sr);
  const hi = Math.min(x.length, Math.round(maxS * sr));
  let best = hi;
  let bestE = Infinity;
  for (let i = lo; i + FRAME <= hi; i += FRAME / 2) {
    const e = rms(x, i, i + FRAME);
    if (e <= bestE) {
      bestE = e;
      best = i + FRAME / 2;
    }
  }
  return Math.round(best);
}

/** Length in seconds of the quiet stretch at the end of x, compared with the loudness of the whole buffer. */
export function trailingPause(x: Float32Array, sr = SAMPLE_RATE): number {
  const level = rms(x);
  if (level === 0) return x.length / sr;
  const quiet = level * 0.25;
  let n = 0;
  for (let i = x.length - FRAME; i >= 0; i -= FRAME) {
    if (rms(x, i, i + FRAME) > quiet) break;
    n += FRAME;
  }
  return n / sr;
}

export class Chunker {
  private buf: Float32Array = new Float32Array(SAMPLE_RATE * 4);
  private len = 0;
  /** Absolute sample index of buf[0]. */
  private offset = 0;
  private readonly min: number;
  private readonly max: number;
  private readonly pause: number;
  /** Below this RMS a whole window counts as silence. */
  silenceLevel = 0.004;

  constructor(opts: ChunkerOptions = {}) {
    this.min = opts.minSeconds ?? 4;
    this.max = opts.maxSeconds ?? 10;
    this.pause = opts.pauseSeconds ?? 0.45;
  }

  /** Seconds of audio received so far. */
  get received(): number {
    return (this.offset + this.len) / SAMPLE_RATE;
  }

  push(samples: Float32Array): Window[] {
    if (this.len + samples.length > this.buf.length) {
      const next = new Float32Array(Math.max(this.buf.length * 2, this.len + samples.length));
      next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
    this.buf.set(samples, this.len);
    this.len += samples.length;

    const out: Window[] = [];
    for (;;) {
      const w = this.next();
      if (!w) break;
      out.push(w);
    }
    return out;
  }

  private next(): Window | null {
    const have = this.len / SAMPLE_RATE;
    if (have < this.min) return null;
    const view = this.buf.subarray(0, this.len);
    let cut: number;
    if (have >= this.max) {
      cut = quietestCut(view, this.min, this.max);
    } else if (trailingPause(view) >= this.pause) {
      cut = this.len - Math.round((this.pause / 2) * SAMPLE_RATE);
    } else {
      return null;
    }
    return this.take(cut);
  }

  private take(cut: number): Window {
    const samples = this.buf.slice(0, cut);
    const w: Window = { start: this.offset / SAMPLE_RATE, samples, silent: rms(samples) < this.silenceLevel };
    this.buf.copyWithin(0, cut, this.len);
    this.len -= cut;
    this.offset += cut;
    return w;
  }

  /** Whatever is left (end of file or mic stopped). */
  flush(): Window | null {
    if (this.len < SAMPLE_RATE * 0.3) {
      this.offset += this.len;
      this.len = 0;
      return null;
    }
    return this.take(this.len);
  }
}
