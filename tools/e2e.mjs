// Headless end-to-end check of file-playback mode with the real Whisper model.
//   npm run build && npx vite preview --port 4317 &   then   node tools/e2e.mjs [baseUrl]
// Needs a Chromium binary: set CHROME=path/to/chrome (headless shell is fine). No window is opened.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:4317/';
const CHROME = process.env.CHROME;
const OUT = path.resolve('docs/screens');
fs.mkdirSync(OUT, { recursive: true });
const profile = process.env.PROFILE_DIR ?? path.join(os.tmpdir(), 'backtrack-e2e-profile');

const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures.push(what);
};

const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: CHROME,
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--hide-scrollbars'],
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
  acceptDownloads: true,
});
const page = ctx.pages()[0] ?? (await ctx.newPage());
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.evaluate(() => document.fonts.ready);
check(await page.evaluate(() => crossOriginIsolated), 'page is cross-origin isolated (WASM threads available)');
await page.screenshot({ path: `${OUT}/1-start.png` });

const t0 = Date.now();
await page.click('#start-demo');
await page.waitForSelector('#live:not([hidden])', { timeout: 240_000 });
const model = await page.evaluate(() => window.backtrack.model);
console.log(`model ready in ${((Date.now() - t0) / 1000).toFixed(1)} s on ${model.device}`);
check(model.state === 'ready', 'speech model loaded');

// Wait for captions, then backtrack.
await page.waitForFunction(() => window.backtrack.sentences.filter((s) => s.closed).length >= 3, null, { timeout: 120_000 });
await page.waitForFunction(() => window.backtrack.now > 30, null, { timeout: 60_000 });
await page.keyboard.press('Space');
await page.waitForSelector('#panel-body:not([hidden]) #held li.focus', { timeout: 30_000 });
const focus = await page.textContent('#held li.focus');
const heldAt = await page.evaluate(() => window.backtrack.log.find((l) => l.event === 'backtrack').detail.at);
const expected = await page.evaluate((at) => {
  const ss = window.backtrack.sentences;
  let f;
  for (const s of ss) if (s.start <= at - 1.5) f = s;
  return f?.text;
}, heldAt);
check(!!focus && focus.trim().startsWith(expected?.trim().slice(0, 20) ?? '###'), `Backtrack holds the sentence spoken just before the key press: "${focus?.trim()}"`);
await page.waitForTimeout(600);
await page.screenshot({ path: `${OUT}/2-backtrack.png` });

// Captions keep coming while the sentence is held.
const before = await page.evaluate(() => window.backtrack.sentences.length);
await page.waitForFunction((n) => window.backtrack.sentences.length > n, before, { timeout: 30_000 });
check(true, 'captions keep arriving while a sentence is held');
check(await page.evaluate(() => !document.getElementById('panel-body').hidden), 'held sentence stays on screen');

// Pin the held sentence, move focus up and pin that one too, then go back to live.
await page.keyboard.press('KeyP');
await page.keyboard.press('ArrowUp');
await page.keyboard.press('KeyP');
await page.waitForTimeout(400);
await page.screenshot({ path: `${OUT}/3-pinned.png` });
const heldPins = await page.evaluate(() => window.backtrack.pins.map((p) => p.sentenceId));
check(heldPins.length === 2 && heldPins[0] - heldPins[1] === 1, `P pins the held sentence, then ArrowUp + P pins the one before it (${heldPins})`);
await page.keyboard.press('Escape');
check(await page.evaluate(() => document.getElementById('panel-body').hidden), 'Esc returns to live');

// Pin "right now" later in the lecture.
await page.waitForFunction(() => window.backtrack.now > 75, null, { timeout: 90_000 });
await page.keyboard.press('KeyP');
check((await page.evaluate(() => window.backtrack.pins.length)) === 3, 'three pins recorded');

// Let the recording finish and the transcription catch up.
await page.waitForFunction(() => window.backtrack.ended, null, { timeout: 120_000 });
await page.waitForFunction(() => window.backtrack.busy === 0 && !window.backtrack.sentences.some((s) => !s.closed), null, { timeout: 120_000 });
check((await page.evaluate(() => window.backtrack.covered)) > 107, 'the whole recording was transcribed, up to the last window');
await page.waitForTimeout(400);
check(await page.locator('#pause').isHidden(), 'no Pause/Resume button once the recording has ended');
await page.screenshot({ path: `${OUT}/4-live-end.png` });
const stats = await page.evaluate(() => ({ ...window.backtrack.stats, sentences: window.backtrack.sentences.length }));
const transcript = await page.evaluate(() => window.backtrack.sentences.map((s) => s.text).join(' '));
check(/candle/i.test(transcript) && /tallow/i.test(transcript), 'transcript mentions candles and tallow');
console.log(`windows ${stats.windows}, audio ${stats.audioSeconds.toFixed(1)} s, inference ${(stats.inferMs / 1000).toFixed(1)} s, real-time factor ${(stats.inferMs / 1000 / stats.audioSeconds).toFixed(2)}, sentences ${stats.sentences}`);
// Caption delay: from the moment the last word of a window was spoken to the moment its text was on screen.
const windows = await page.evaluate(() => {
  const start = window.backtrack.log.find((l) => l.event === 'start').t;
  return window.backtrack.log.filter((l) => l.event === 'window').map((l) => ({ ...l.detail, delay: +((l.t - start) / 1000 - l.detail.end).toFixed(2) }));
});
const delays = windows.map((w) => w.delay).sort((a, b) => a - b);
const lengths = windows.map((w) => w.end - w.start);
stats.delayMedian = delays[Math.floor(delays.length / 2)];
stats.delayMax = delays.at(-1);
console.log(`window length ${Math.min(...lengths).toFixed(1)}-${Math.max(...lengths).toFixed(1)} s; text on screen ${stats.delayMedian} s (median), ${stats.delayMax} s (max) after the window's last word`);
fs.writeFileSync(path.join(OUT, '..', 'e2e-run.json'), JSON.stringify({ when: new Date().toISOString(), device: model.device, model: model.name, stats, windows, transcript }, null, 2));

// Review.
await page.click('#finish');
await page.waitForSelector('#review:not([hidden])');
const cards = await page.$$eval('#cards .card blockquote', (b) => b.map((x) => x.textContent));
check(cards.length >= 2 && cards.length <= 3, `review shows ${cards.length} cards for 3 pins`);
await page.fill('#cards textarea >> nth=0', 'What is tallow made from?');
await page.waitForTimeout(1200);
await page.screenshot({ path: `${OUT}/5-review.png`, fullPage: true });
const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
const md = fs.readFileSync(await download.path(), 'utf8');
fs.writeFileSync(path.join(OUT, '..', 'sample-review.md'), md);
check(md.includes('## 1. At ') && md.includes('My question: What is tallow made from?'), 'Markdown export has cards and the typed question');

// Saved in IndexedDB and listed on the start page.
await page.click('#new');
await page.waitForSelector('#past:not([hidden]) #past-list li');
check(true, 'session saved and listed after "New session"');

// Reading settings: high contrast + easy font + XL.
await page.click('#open-settings');
await page.check('#set-contrast');
await page.check('#set-font');
await page.click('label:has(input[name=size][value=xl])');
await page.click('dialog .dialog-actions button');
await page.click('#past-list button[data-open]');
await page.waitForSelector('#review:not([hidden])');
await page.evaluate(() => window.scrollTo(0, 0));
await page.waitForTimeout(1200);
await page.screenshot({ path: `${OUT}/6-review-contrast.png` });
check(await page.evaluate(() => document.documentElement.dataset.contrast === 'high'), 'high contrast applies');
// Reset settings for the next run.
await page.evaluate(() => localStorage.removeItem('backtrack.settings'));

// Phone width: no sideways scrolling on any view.
await page.setViewportSize({ width: 375, height: 812 });
await page.goto(BASE, { waitUntil: 'networkidle' });
const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
check(over <= 0, `no horizontal overflow at 375 px (start), overflow ${over}`);
await page.screenshot({ path: `${OUT}/7-phone-start.png` });
await page.click('#past-list button[data-open]');
await page.waitForSelector('#review:not([hidden])');
const overReview = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
check(overReview <= 0, `no horizontal overflow at 375 px (review), overflow ${overReview}`);

check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
await ctx.close();
if (failures.length) {
  console.log(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
