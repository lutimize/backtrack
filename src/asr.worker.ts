// Whisper runs here, off the main thread. Audio never leaves the device: only the model files are downloaded.
// CPU (WebAssembly, 8-bit weights) on purpose: Whisper tiny.en is about 39 MB that way and ran 5x faster than
// real time in our headless test, while the WebGPU build of the same model is about 114 MB to download.
import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';
import type { Fragment } from './core/transcript';

env.allowLocalModels = false;

export type WorkerIn = { type: 'load'; model: string } | { type: 'transcribe'; id: number; start: number; samples: Float32Array };

export type WorkerOut =
  | { type: 'progress'; file: string; loaded: number; total: number }
  | { type: 'ready'; device: 'wasm'; model: string; loadMs: number }
  | { type: 'error'; message: string }
  | { type: 'result'; id: number; start: number; end: number; fragments: Fragment[]; ms: number };

let asr: AutomaticSpeechRecognitionPipeline | null = null;
const post = (m: WorkerOut) => (self as unknown as Worker).postMessage(m);

async function load(model: string) {
  const t0 = performance.now();
  const files = new Map<string, { loaded: number; total: number }>();
  const progress_callback = (p: { status: string; file?: string; loaded?: number; total?: number }) => {
    if (p.status !== 'progress' || !p.file) return;
    files.set(p.file, { loaded: p.loaded ?? 0, total: p.total ?? 0 });
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) {
      loaded += f.loaded;
      total += f.total;
    }
    post({ type: 'progress', file: p.file, loaded, total });
  };
  asr = null;
  asr = (await pipeline('automatic-speech-recognition', model, { device: 'wasm', dtype: 'q8', progress_callback })) as AutomaticSpeechRecognitionPipeline;
  post({ type: 'ready', device: 'wasm', model, loadMs: performance.now() - t0 });
}

// Windows arrive faster than they are transcribed on slow machines; handle them strictly in order.
let queue: Promise<void> = Promise.resolve();

self.onmessage = (e: MessageEvent<WorkerIn>) => {
  const m = e.data;
  if (m.type === 'load') {
    queue = queue.then(() => load(m.model)).catch((err) => post({ type: 'error', message: String(err?.message ?? err) }));
    return;
  }
  queue = queue
    .then(async () => {
      if (!asr) return;
      const t0 = performance.now();
      const duration = m.samples.length / 16000;
      const out = (await asr(m.samples, { return_timestamps: true })) as {
        text: string;
        chunks?: { text: string; timestamp: [number, number | null] }[];
      };
      const chunks = out.chunks?.length ? out.chunks : [{ text: out.text, timestamp: [0, duration] as [number, number | null] }];
      const fragments: Fragment[] = chunks.map((c) => ({
        text: c.text,
        start: m.start + Math.min(c.timestamp[0] ?? 0, duration),
        end: m.start + Math.min(c.timestamp[1] ?? duration, duration),
      }));
      post({ type: 'result', id: m.id, start: m.start, end: m.start + duration, fragments, ms: performance.now() - t0 });
    })
    .catch((err) => post({ type: 'error', message: String(err?.message ?? err) }));
};
