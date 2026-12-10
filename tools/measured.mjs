// Summarise repeated `npm run e2e` runs (docs/e2e-run-1.json, -2, -3 ...) into docs/measured.json:
// a Markdown table for the README and short lines for the demo video. Nothing here is typed by hand.
//   node tools/measured.mjs
import fs from 'node:fs';
import { wer } from './wer.mjs';

const files = fs.readdirSync('docs').filter((f) => /^e2e-run-\d+\.json$/.test(f)).sort();
if (!files.length) throw new Error('no docs/e2e-run-N.json files');
const runs = files.map((f) => {
  const r = JSON.parse(fs.readFileSync(`docs/${f}`, 'utf8'));
  const s = r.stats;
  return {
    file: f,
    windows: s.windows,
    audio: s.audioSeconds,
    infer: s.inferMs / 1000,
    rtf: s.inferMs / 1000 / s.audioSeconds,
    delayMedian: s.delayMedian,
    delayMax: s.delayMax,
    ...wer(r.transcript),
  };
});
const range = (k, d = 1, scale = 1) => {
  const v = runs.map((r) => r[k] * scale);
  const lo = Math.min(...v).toFixed(d), hi = Math.max(...v).toFixed(d);
  return lo === hi ? lo : `${lo} to ${hi}`;
};

const rows = runs.map(
  (r, i) =>
    `| ${i + 1} | ${r.windows} | ${r.audio.toFixed(1)} s | ${r.infer.toFixed(1)} s | ${r.rtf.toFixed(2)} | ${r.delayMedian.toFixed(2)} s / ${r.delayMax.toFixed(2)} s | ${r.errors} / ${r.words} = ${(100 * r.rate).toFixed(1)}% |`,
);
const markdown = [
  '| Run | Windows | Audio | Model time | Real-time factor | Text on screen after the window ends (median / max) | Word errors (WER) |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  ...rows,
  '',
  `Real-time factor = model time / audio length (below 1 means faster than the lecturer speaks). A window is 4 to 10 s of audio, so a caption appears roughly one window plus ${range('delayMedian')} s (median) after the words were spoken.`,
].join('\n');

const video_lines = [
  `Measured on one Windows desktop, ${runs.length} runs of the demo lecture:`,
  `model time ${range('rtf', 2)} x the audio length, captions on screen a median ${range('delayMedian')} s after each window,`,
  `${range('rate', 1, 100)}% word error rate against Faraday's printed text.`,
];

fs.writeFileSync('docs/measured.json', JSON.stringify({ runs, markdown, video_lines }, null, 2) + '\n');
console.log(markdown + '\n\n' + video_lines.join('\n'));
