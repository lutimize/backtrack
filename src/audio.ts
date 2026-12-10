// Audio sources: a recorded lecture file (played back as if live) or the microphone.
// Both hand 16 kHz mono samples to onSamples as time passes, and keep the audio for "hear it again".
import { SAMPLE_RATE } from './core/chunker';

export interface Source {
  kind: 'file' | 'mic';
  /** Seconds since the lecture started, on the same clock as the transcript. */
  now(): number;
  /** Total length, when known (file). */
  duration: number | null;
  stop(): void;
  pause(): void;
  resume(): void;
  paused(): boolean;
  /** Mono 16 kHz audio between two times, for replay. */
  slice(from: number, to: number): Float32Array;
}

export async function decodeTo16k(data: ArrayBuffer): Promise<Float32Array> {
  const ctx = new AudioContext();
  const decoded = await ctx.decodeAudioData(data);
  await ctx.close();
  const length = Math.ceil(decoded.duration * SAMPLE_RATE);
  const off = new OfflineAudioContext(1, length, SAMPLE_RATE);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const rendered = await off.startRendering();
  return rendered.getChannelData(0).slice();
}

/** Plays a lecture recording and feeds the samples that have been "heard" so far. */
export async function fileSource(
  blob: Blob,
  onSamples: (x: Float32Array) => void,
  onEnd: () => void,
): Promise<Source> {
  const pcm = await decodeTo16k(await blob.arrayBuffer());
  const audio = new Audio(URL.createObjectURL(blob));
  audio.preload = 'auto';
  let fed = 0;
  let ended = false;
  const feed = () => {
    const target = Math.min(pcm.length, Math.floor(audio.currentTime * SAMPLE_RATE));
    if (target > fed) {
      onSamples(pcm.subarray(fed, target));
      fed = target;
    }
  };
  const timer = window.setInterval(feed, 100);
  audio.addEventListener('ended', () => {
    if (ended) return;
    ended = true;
    if (fed < pcm.length) onSamples(pcm.subarray(fed));
    fed = pcm.length;
    window.clearInterval(timer);
    onEnd();
  });
  await audio.play();
  return {
    kind: 'file',
    now: () => audio.currentTime,
    duration: pcm.length / SAMPLE_RATE,
    stop() {
      window.clearInterval(timer);
      audio.pause();
      URL.revokeObjectURL(audio.src);
    },
    pause: () => audio.pause(),
    resume: () => void audio.play(),
    paused: () => audio.paused,
    slice: (a, b) => pcm.slice(Math.max(0, Math.floor(a * SAMPLE_RATE)), Math.floor(b * SAMPLE_RATE)),
  };
}

/** Linear-interpolation resampler for mic input when the browser will not open a 16 kHz context. */
export function resample(x: Float32Array, from: number, to = SAMPLE_RATE): Float32Array {
  if (from === to) return x;
  const n = Math.floor((x.length * to) / from);
  const out = new Float32Array(n);
  const step = from / to;
  for (let i = 0; i < n; i++) {
    const p = i * step;
    const j = Math.floor(p);
    const f = p - j;
    out[i] = x[j] * (1 - f) + (x[Math.min(j + 1, x.length - 1)] ?? 0) * f;
  }
  return out;
}

const KEEP_SECONDS = 15 * 60;

export async function micSource(onSamples: (x: Float32Array) => void): Promise<Source> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  let ctx: AudioContext;
  try {
    ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    ctx.createMediaStreamSource(stream).disconnect();
  } catch {
    ctx = new AudioContext();
  }
  await ctx.audioWorklet.addModule(new URL('./capture.worklet.js', import.meta.url));
  const node = new AudioWorkletNode(ctx, 'capture');
  const src = ctx.createMediaStreamSource(stream);
  src.connect(node);

  // Keep the most recent audio for replay.
  const keep = new Float32Array(KEEP_SECONDS * SAMPLE_RATE);
  let total = 0;
  let isPaused = false;
  node.port.onmessage = (e: MessageEvent<Float32Array>) => {
    if (isPaused) return;
    const x = resample(e.data, ctx.sampleRate);
    for (let i = 0; i < x.length; i++) keep[(total + i) % keep.length] = x[i];
    total += x.length;
    onSamples(x);
  };
  return {
    kind: 'mic',
    now: () => total / SAMPLE_RATE,
    duration: null,
    stop() {
      if (ctx.state === 'closed') return;
      src.disconnect();
      node.disconnect();
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close();
    },
    pause: () => (isPaused = true),
    resume: () => (isPaused = false),
    paused: () => isPaused,
    slice(a, b) {
      const from = Math.max(Math.floor(a * SAMPLE_RATE), total - keep.length, 0);
      const to = Math.min(Math.floor(b * SAMPLE_RATE), total);
      const out = new Float32Array(Math.max(0, to - from));
      for (let i = 0; i < out.length; i++) out[i] = keep[(from + i) % keep.length];
      return out;
    },
  };
}

let player: { ctx: AudioContext; node: AudioBufferSourceNode; done: () => void } | null = null;

/** Play a stretch of 16 kHz audio (the missed sentence). Resolves when it ends or is stopped. */
export function playPcm(x: Float32Array, rate = 0.9): Promise<void> {
  stopPcm();
  const ctx = new AudioContext();
  const buf = ctx.createBuffer(1, x.length, SAMPLE_RATE);
  buf.copyToChannel(new Float32Array(x), 0);
  const node = ctx.createBufferSource();
  node.buffer = buf;
  node.playbackRate.value = rate;
  node.connect(ctx.destination);
  return new Promise((resolve) => {
    player = { ctx, node, done: resolve };
    node.onended = () => {
      if (player?.node === node) stopPcm();
      resolve();
    };
    node.start();
  });
}

export function stopPcm(): void {
  if (!player) return;
  const p = player;
  player = null;
  // Closing the context can drop the node's `ended` event, so settle the caller here
  // (otherwise a lecture paused for the replay would never resume after Esc).
  p.done();
  try {
    p.node.stop();
  } catch {
    /* already stopped */
  }
  void p.ctx.close();
}
