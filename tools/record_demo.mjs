// Records the demo video source: the real app in file mode, driven by keyboard and mouse in headless Chromium.
// Frames come from the DevTools screencast (real time, nothing is staged); a JSON timeline records key presses,
// cuts and when the lecture audio played, so tools/compose_demo.py can rebuild the sound track in sync.
//   node tools/record_demo.mjs <baseUrl> <outDir>      (CHROME=path to a Chromium binary)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright-core';

const [BASE = 'http://127.0.0.1:4317/', OUT = path.join(os.tmpdir(), 'backtrack-demo')] = process.argv.slice(2);
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'frames'), { recursive: true });

const ctx = await chromium.launchPersistentContext(process.env.PROFILE_DIR ?? path.join(os.tmpdir(), 'backtrack-demo-profile'), {
  executablePath: process.env.CHROME,
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--hide-scrollbars'],
  viewport: { width: 1280, height: 640 },
  deviceScaleFactor: 1.5,
  acceptDownloads: true,
});
const page = ctx.pages()[0] ?? (await ctx.newPage());

// A visible cursor (headless screenshots have none) and a log of media playback with wall-clock times.
await page.addInitScript(() => {
  const media = [];
  window.__media = media;
  const P = HTMLMediaElement.prototype;
  const origPlay = P.play;
  P.play = function () {
    if (!this.__logged) {
      this.__logged = true;
      for (const ev of ['playing', 'pause', 'ended'])
        this.addEventListener(ev, () => media.push({ kind: 'lecture', ev, wall: Date.now() / 1000, ct: this.currentTime }));
    }
    return origPlay.call(this);
  };
  const origStart = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (...a) {
    // Decoding the lecture to 16 kHz also starts a source node, in an OfflineAudioContext: not a replay.
    if (this.context instanceof OfflineAudioContext) return origStart.apply(this, a);
    media.push({ kind: 'replay', ev: 'start', wall: Date.now() / 1000, rate: this.playbackRate.value, seconds: this.buffer.duration });
    this.addEventListener('ended', () => media.push({ kind: 'replay', ev: 'ended', wall: Date.now() / 1000 }));
    return origStart.apply(this, a);
  };
  addEventListener('DOMContentLoaded', () => {
    const c = document.createElement('div');
    c.id = '__cursor';
    c.innerHTML =
      '<svg width="26" height="34" viewBox="0 0 26 34"><path d="M2 2v26l7-6 5 10 4-2-5-10h9L2 2Z" fill="#fff" stroke="#111" stroke-width="2" stroke-linejoin="round"/></svg>';
    Object.assign(c.style, { position: 'fixed', left: '0', top: '0', zIndex: 2147483647, pointerEvents: 'none', transform: 'translate(900px,520px)' });
    document.documentElement.appendChild(c);
    const ring = document.createElement('div');
    Object.assign(ring.style, { position: 'fixed', left: '-18px', top: '-18px', width: '36px', height: '36px', borderRadius: '50%', border: '3px solid #1f6c9f', opacity: '0', zIndex: 2147483646, pointerEvents: 'none' });
    document.documentElement.appendChild(ring);
    addEventListener('mousemove', (e) => (c.style.transform = `translate(${e.clientX - 2}px,${e.clientY - 2}px)`), true);
    addEventListener('mousedown', (e) => {
      ring.style.transform = `translate(${e.clientX}px,${e.clientY}px) scale(0.6)`;
      ring.animate([{ opacity: 0.9, transform: `translate(${e.clientX}px,${e.clientY}px) scale(0.6)` }, { opacity: 0, transform: `translate(${e.clientX}px,${e.clientY}px) scale(1.6)` }], { duration: 500, easing: 'ease-out' });
    }, true);
  });
});

const marks = [];
const mark = (name, extra = {}) => {
  marks.push({ name, wall: Date.now() / 1000, ...extra });
  console.log(`${new Date().toISOString().slice(11, 19)} ${name}`);
};
const appNow = () => page.evaluate(() => window.backtrack.now);
const waitNow = (s) => page.waitForFunction((x) => window.backtrack.now >= x, s, { timeout: 180_000, polling: 50 });
const key = async (k, label) => {
  mark('key', { key: label ?? k });
  await page.keyboard.press(k);
};
let mouse = { x: 900, y: 520 };
const moveTo = async (sel, dur = 900) => {
  const b = await page.locator(sel).first().boundingBox();
  const to = { x: b.x + b.width * 0.5, y: b.y + b.height * 0.55 };
  const steps = Math.round(dur / 16);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = (1 - Math.cos(Math.PI * t)) / 2;
    await page.mouse.move(mouse.x + (to.x - mouse.x) * e, mouse.y + (to.y - mouse.y) * e);
    await page.waitForTimeout(16);
  }
  mouse = to;
};
const click = async (sel) => {
  await moveTo(sel);
  await page.waitForTimeout(150);
  mark('click', { sel });
  await page.mouse.down();
  await page.waitForTimeout(90);
  await page.mouse.up();
};

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.evaluate(() => document.fonts.ready);
// Warm the model cache so the recording does not show a long download.
const cdp = await ctx.newCDPSession(page);
const frames = [];
let n = 0;
cdp.on('Page.screencastFrame', async (f) => {
  const file = `f${String(n++).padStart(5, '0')}.jpg`;
  fs.writeFileSync(path.join(OUT, 'frames', file), Buffer.from(f.data, 'base64'));
  frames.push({ file, wall: f.metadata.timestamp });
  await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
});
await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: 1920, maxHeight: 960, everyNthFrame: 1 });
await page.mouse.move(mouse.x, mouse.y);
await page.waitForTimeout(800);

mark('intro');
await page.waitForTimeout(2200);
await click('#start-demo');
await page.waitForSelector('#live:not([hidden])', { timeout: 240_000 });
mark('live');

// The "candlewood" sentence starts about 14 s in. Press Space while it is being spoken.
await waitNow(20.6);
await key('Space');
await page.waitForFunction(() => /Candlewood|candlewood|candle-wood/i.test(document.querySelector('#held li.focus')?.textContent ?? ''), null, { timeout: 60_000 });
mark('focus-shown', { now: await appNow() });
await page.waitForTimeout(2200);
await key('KeyR', 'R');
await page.waitForFunction(() => window.__media.some((m) => m.kind === 'replay' && m.ev === 'ended'), null, { timeout: 30_000 });
await page.waitForTimeout(600);
await key('KeyP', 'P');
await page.waitForTimeout(2200);
await key('Escape', 'Esc');
await page.waitForTimeout(3000);
mark('cut-from', { now: await appNow() });

// Later: pin without stopping, on the sentence about dipping cotton in tallow.
await waitNow(57);
mark('cut-to', { now: await appNow() });
await waitNow(83.2);
await key('KeyP', 'P');
await page.waitForTimeout(5000);
mark('cut-from', { now: await appNow() });

await page.waitForFunction(() => window.backtrack.ended && window.backtrack.busy === 0 && window.backtrack.sentences.every((s) => s.closed), null, { timeout: 180_000 });
await page.waitForTimeout(800);
mark('cut-to', { now: await appNow() });
await page.waitForTimeout(800);
await click('#finish');
await page.waitForSelector('#review:not([hidden])');
mark('review');
await page.waitForTimeout(2600);
await moveTo('#cards textarea >> nth=0');
await page.mouse.down();
await page.mouse.up();
await page.keyboard.type('Is candlewood a real kind of tree?', { delay: 55 });
await page.waitForTimeout(900);
await page.mouse.wheel(0, 260);
await page.waitForTimeout(1600);
await page.mouse.wheel(0, -260);
await page.waitForTimeout(800);
const dl = page.waitForEvent('download');
await click('#download');
await dl;
mark('downloaded');
await page.waitForTimeout(1500);
await click('#open-settings');
mark('settings');
await page.waitForTimeout(700);
await click('label:has(input[name=size][value=l])');
await page.waitForTimeout(500);
await click('#set-font');
await page.waitForTimeout(500);
await click('#set-contrast');
await page.waitForTimeout(900);
await click('dialog .dialog-actions button');
await page.waitForTimeout(3000);
mark('end');

await cdp.send('Page.stopScreencast');
const media = await page.evaluate(() => window.__media);
const stats = await page.evaluate(() => ({ ...window.backtrack.stats }));
const hears = await page.evaluate(() => window.backtrack.log.filter((l) => l.event === 'hear').map((l) => l.detail));
media.filter((m) => m.kind === 'replay' && m.ev === 'start').forEach((m, i) => Object.assign(m, hears[i]));
await page.evaluate(() => localStorage.removeItem('backtrack.settings'));
fs.writeFileSync(path.join(OUT, 'timeline.json'), JSON.stringify({ frames, marks, media, stats }, null, 1));
await ctx.close();
console.log(`frames ${frames.length} -> ${OUT}`);
