// Word error rate of a Backtrack transcript against the printed text of the demo lecture.
//   node tools/wer.mjs [docs/e2e-run.json] [docs/reference-excerpt.txt]
// The reference is Faraday's printed text (Project Gutenberg #14474). The LibriVox reader may differ from the
// print in places, so the number counts those differences as errors too.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const words = (s) =>
  s
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/-/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

/** Word-level Levenshtein distance of a transcript against the reference text. */
export function wer(transcript, refFile = 'docs/reference-excerpt.txt') {
  const ref = words(fs.readFileSync(refFile, 'utf8'));
  const hyp = words(transcript);
  const d = Array.from({ length: ref.length + 1 }, (_, i) => [i, ...new Array(hyp.length).fill(0)]);
  for (let j = 1; j <= hyp.length; j++) d[0][j] = j;
  for (let i = 1; i <= ref.length; i++)
    for (let j = 1; j <= hyp.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
  const errors = d[ref.length][hyp.length];
  return { errors, words: ref.length, rate: errors / ref.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [runFile = 'docs/e2e-run.json', refFile = 'docs/reference-excerpt.txt'] = process.argv.slice(2);
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  const { errors, words: n, rate } = wer(run.transcript, refFile);
  console.log(`${run.model} on ${run.device}: ${errors} word errors / ${n} reference words = WER ${(100 * rate).toFixed(1)}%`);
}
