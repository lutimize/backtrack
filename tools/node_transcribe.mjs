// Transcribe raw 16 kHz mono float32 audio with the same Whisper model the app uses, in Node.
// Used to pick the demo excerpt and to measure word error rate against a reference text.
//   node tools/node_transcribe.mjs <file.f32> [startSec] [durSec]
import fs from 'node:fs';
import { pipeline } from '@huggingface/transformers';

const [file, start = '0', dur = '60'] = process.argv.slice(2);
const buf = fs.readFileSync(file);
const all = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
const s0 = Math.round(+start * 16000);
const audio = all.slice(s0, s0 + Math.round(+dur * 16000));

const asr = await pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny.en', { dtype: 'q8' });
const t0 = performance.now();
const out = await asr(audio, { return_timestamps: true, chunk_length_s: 30, stride_length_s: 5 });
const ms = performance.now() - t0;
for (const c of out.chunks ?? []) {
  const [a, b] = c.timestamp;
  console.log(`${(+start + a).toFixed(1).padStart(7)} ${(b == null ? '?' : (+start + b).toFixed(1)).padStart(7)} ${c.text}`);
}
console.error(`audio ${dur}s, inference ${(ms / 1000).toFixed(1)}s`);
