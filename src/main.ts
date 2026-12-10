import { Chunker, type Window } from './core/chunker';
import { TranscriptBuffer, type Sentence } from './core/transcript';
import { backtrackView, buildCards, cardsToMarkdown, clock, missedSentence, type Pin, type ReviewCard } from './core/backtrack';
import { fileSource, micSource, playPcm, stopPcm, type Source } from './audio';
import { deleteSession, listSessions, saveSession, type SavedSession } from './store';
import type { WorkerIn, WorkerOut } from './asr.worker';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const DEMO_URL = '/demo/faraday-candle-lecture1.mp3';
const DEMO_TITLE = 'Faraday, The Chemical History of a Candle, Lecture I';

/* ---------------- settings ---------------- */

interface Settings {
  size: string;
  spacing: string;
  contrast: boolean;
  easyFont: boolean;
  model: string;
}
const DEFAULTS: Settings = { size: 'm', spacing: '1.7', contrast: false, easyFont: false, model: 'onnx-community/whisper-tiny.en' };
const settings: Settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('backtrack.settings') ?? '{}') };

function applySettings() {
  const root = document.documentElement;
  root.dataset.size = settings.size;
  root.style.setProperty('--spacing', settings.spacing);
  root.dataset.contrast = settings.contrast ? 'high' : 'normal';
  root.dataset.font = settings.easyFont ? 'easy' : 'default';
  localStorage.setItem('backtrack.settings', JSON.stringify(settings));
}

function initSettings() {
  const dlg = $<HTMLDialogElement>('settings');
  const sync = () => {
    for (const key of ['size', 'spacing', 'model'] as const) {
      const input = dlg.querySelector<HTMLInputElement>(`input[name="${key}"][value="${settings[key]}"]`);
      if (input) input.checked = true;
    }
    $<HTMLInputElement>('set-contrast').checked = settings.contrast;
    $<HTMLInputElement>('set-font').checked = settings.easyFont;
  };
  $('open-settings').addEventListener('click', () => {
    sync();
    dlg.showModal();
  });
  dlg.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement;
    if (t.name === 'size' || t.name === 'spacing' || t.name === 'model') settings[t.name] = t.value;
    if (t.id === 'set-contrast') settings.contrast = t.checked;
    if (t.id === 'set-font') settings.easyFont = t.checked;
    applySettings();
  });
  applySettings();
}

/* ---------------- speech model (worker) ---------------- */

const worker = new Worker(new URL('./asr.worker.ts', import.meta.url), { type: 'module' });
let model: { state: 'idle' | 'loading' | 'ready' | 'error'; name: string; device?: string; error?: string } = { state: 'idle', name: '' };
let modelReady: Promise<void> | null = null;
let onModelReady: (() => void) | null = null;
let onModelError: ((e: Error) => void) | null = null;
const results = new Map<number, (m: Extract<WorkerOut, { type: 'result' }>) => void>();
const stats = { windows: 0, audioSeconds: 0, inferMs: 0 };

worker.onmessage = (e: MessageEvent<WorkerOut>) => {
  const m = e.data;
  if (m.type === 'progress') {
    const pct = m.total ? Math.min(100, (m.loaded / m.total) * 100) : 0;
    $('loading-bar').style.width = `${pct}%`;
    $('loading-text').textContent = `Downloading the speech model: ${(m.loaded / 1e6).toFixed(1)} of ${(m.total / 1e6).toFixed(1)} MB`;
  } else if (m.type === 'ready') {
    model = { state: 'ready', name: m.model, device: m.device };
    renderModelChip();
    onModelReady?.();
  } else if (m.type === 'error') {
    if (model.state === 'loading') {
      model = { state: 'error', name: model.name, error: m.message };
      onModelError?.(new Error(m.message));
    } else toast(`Speech model error: ${m.message}`);
    renderModelChip();
  } else if (m.type === 'result') {
    stats.windows++;
    stats.audioSeconds += m.end - m.start;
    stats.inferMs += m.ms;
    const done = results.get(m.id);
    results.delete(m.id);
    done?.(m);
  }
};

function ensureModel(): Promise<void> {
  if (modelReady && model.name === settings.model && model.state !== 'error') return modelReady;
  model = { state: 'loading', name: settings.model };
  renderModelChip();
  modelReady = new Promise<void>((resolve, reject) => {
    onModelReady = resolve;
    onModelError = reject;
  });
  worker.postMessage({ type: 'load', model: settings.model } satisfies WorkerIn);
  return modelReady;
}

function renderModelChip() {
  const chip = $('model-chip');
  chip.hidden = model.state === 'idle';
  chip.className = model.state === 'ready' ? 'chip' : 'chip wait';
  const short = model.name.replace('onnx-community/whisper-', 'Whisper ');
  chip.textContent =
    model.state === 'ready' ? `${short} · on this device` : model.state === 'error' ? 'Model failed to load' : `Loading ${short}`;
}

/* ---------------- session state ---------------- */

let source: Source | null = null;
let buffer = new TranscriptBuffer();
let chunker = new Chunker();
let pins: Pin[] = [];
/** auto: the focus follows the transcript until the student picks a sentence themselves. */
let held: { at: number; focusId: number | null; auto: boolean } | null = null;
let session: { id: string; title: string; createdAt: number; kind: SavedSession['source']; hasAudio: boolean } | null = null;
let nextWindowId = 1;
let nextPinId = 1;
let ended = false;
let followStream = true;
/** Debug/test hook: a log of what happened, read by the E2E test. */
const log: { t: number; event: string; detail?: unknown }[] = [];
(window as unknown as { backtrack: unknown }).backtrack = {
  log,
  stats,
  get sentences() {
    return buffer.sentences;
  },
  get covered() {
    return buffer.covered;
  },
  get pins() {
    return pins;
  },
  get now() {
    return source?.now() ?? 0;
  },
  get ended() {
    return ended;
  },
  /** Windows sent to the model and not answered yet. */
  get busy() {
    return results.size;
  },
  get model() {
    return model;
  },
};

function onWindows(ws: Window[]) {
  for (const w of ws) {
    const end = w.start + w.samples.length / 16000;
    if (w.silent) {
      buffer.append([], end);
      continue;
    }
    const id = nextWindowId++;
    results.set(id, (r) => {
      buffer.append(r.fragments, r.end);
      if (ended && results.size === 0) {
        buffer.finish();
        // The review was opened before the last seconds were written: show them now.
        if (!$('review').hidden) showReview();
      }
      log.push({ t: performance.now(), event: 'window', detail: { start: r.start, end: r.end, ms: Math.round(r.ms), text: r.fragments.map((f) => f.text).join('') } });
      renderLive();
      persistSoon();
    });
    worker.postMessage({ type: 'transcribe', id, start: w.start, samples: w.samples } satisfies WorkerIn, [w.samples.buffer]);
  }
}

function newSession(kind: SavedSession['source'], title: string, hasAudio: boolean) {
  buffer = new TranscriptBuffer();
  chunker = new Chunker();
  pins = [];
  held = null;
  ended = false;
  followStream = true;
  nextPinId = 1;
  session = { id: crypto.randomUUID(), title, createdAt: Date.now(), kind, hasAudio };
  log.length = 0;
  Object.assign(stats, { windows: 0, audioSeconds: 0, inferMs: 0 });
}

async function start(kind: 'demo' | 'file' | 'mic', file?: File) {
  const sources = document.querySelector<HTMLElement>('.sources')!;
  sources.setAttribute('aria-busy', 'true');
  $('loading').hidden = false;
  $('loading-text').textContent = 'Preparing the speech model';
  try {
    await ensureModel();
    $('loading-text').textContent = kind === 'mic' ? 'Waiting for microphone permission' : 'Opening the recording';
    const title = kind === 'demo' ? DEMO_TITLE : kind === 'file' ? file!.name.replace(/\.[^.]+$/, '') : `Class on ${new Date().toLocaleDateString()}`;
    newSession(kind, title, true);
    const feed = (x: Float32Array) => onWindows(chunker.push(x));
    if (kind === 'mic') {
      source = await micSource(feed);
    } else {
      const blob = kind === 'demo' ? await (await fetch(DEMO_URL)).blob() : file!;
      source = await fileSource(blob, feed, finishAudio);
    }
    log.push({ t: performance.now(), event: 'start', detail: { kind } });
    show('live');
    $('pause').hidden = source.kind !== 'file';
    renderLive();
  } catch (err) {
    console.error(err);
    const msg = err instanceof Error ? err.message : String(err);
    $('loading-text').textContent =
      kind === 'mic' && /denied|permission|notallowed/i.test(msg) ? 'Microphone permission was refused. Allow it in the address bar and try again.' : `Could not start: ${msg}`;
    return;
  } finally {
    sources.removeAttribute('aria-busy');
  }
  $('loading').hidden = true;
}

function finishAudio() {
  if (ended) return;
  ended = true;
  const rest = chunker.flush();
  if (rest) onWindows([rest]);
  else buffer.finish();
  if (results.size === 0) buffer.finish();
  log.push({ t: performance.now(), event: 'audio-ended' });
  renderLive();
}

/* ---------------- persistence ---------------- */

let persistTimer = 0;
function persistSoon() {
  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(persist, 800);
}
async function persist() {
  if (!session || buffer.sentences.length === 0) return;
  await saveSession({
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    source: session.kind,
    sentences: buffer.sentences,
    covered: buffer.covered,
    pins,
  }).catch((e) => console.warn('save failed', e));
}

/* ---------------- views ---------------- */

function show(view: 'start' | 'live' | 'review') {
  for (const v of ['start', 'live', 'review']) $(v).hidden = v !== view;
  document.body.dataset.view = view;
  if (view === 'start') void renderPast();
}

function toast(text: string) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  t.style.animation = 'none';
  void t.offsetWidth;
  t.style.animation = '';
  window.clearTimeout((toast as unknown as { timer: number }).timer);
  (toast as unknown as { timer: number }).timer = window.setTimeout(() => (t.hidden = true), 2200);
}

const pinnedIds = () => new Set(buildCards(buffer.sentences, pins).map((c) => c.sentenceId));

function renderLive() {
  if (!session) return;
  const stream = $('stream');
  const pinned = pinnedIds();
  const items = buffer.sentences.slice(-60);
  const newest = items.length - 1;
  stream.innerHTML = items
    .map(
      (s, i) =>
        `<li data-id="${s.id}" class="${[!s.closed ? 'open' : '', i < newest - 3 ? 'old' : '', pinned.has(s.id) ? 'pinned' : '', held?.focusId === s.id ? 'held' : ''].join(' ')}"><time>${clock(s.start)}</time><p>${esc(s.text)}</p></li>`,
    )
    .join('');
  if (followStream) stream.scrollTop = stream.scrollHeight;
  renderPanel(pinned);
  renderTicker();
}

function renderPanel(pinned = pinnedIds()) {
  $('panel-empty').hidden = !!held;
  $('panel-body').hidden = !held;
  if (!held) return;
  const v = backtrackView(buffer.sentences, held.at, ended ? Infinity : buffer.covered);
  if (held.auto || held.focusId === null || !v.sentences.some((s) => s.id === held!.focusId)) held.focusId = v.focusId;
  $('panel-at').textContent = `Held at ${clock(held.at)}`;
  $('held').innerHTML = v.sentences
    .map(
      (s) =>
        `<li data-id="${s.id}" class="${s.id === held!.focusId ? 'focus' : ''} ${pinned.has(s.id) ? 'pinned' : ''}">${esc(s.text)}${pinned.has(s.id) ? '<span class="chip yellow pin-tag">Pinned</span>' : ''}</li>`,
    )
    .join('');
  $('pending').hidden = !v.pending;
  const isPinned = held.focusId !== null && pinned.has(held.focusId);
  const pinBtn = $('pin-held');
  pinBtn.classList.toggle('on', isPinned);
  pinBtn.querySelector('span')!.textContent = isPinned ? 'Pinned' : 'Pin as confusing';
  $<HTMLButtonElement>('hear').disabled = held.focusId === null;
}

function renderTicker() {
  if (!source || !session) return;
  const now = source.now();
  const dur = source.duration;
  $('time').textContent = dur ? `${clock(now)} / ${clock(dur)}` : clock(now);
  const span = dur ?? Math.max(now, 60);
  $('progress').style.width = `${Math.min(100, (now / span) * 100)}%`;
  $('pin-marks').innerHTML = pins.map((p) => `<i style="left:${Math.min(100, (p.at / span) * 100)}%"></i>`).join('');
  const lag = Math.max(0, now - buffer.covered);
  const busy = results.size > 0;
  $('lag').textContent = ended && !busy ? 'Recording finished' : busy || lag > 1 ? `Captions ${lag.toFixed(1)} s behind` : 'Up to date';
  const dot = $('live-dot');
  dot.className = `dot ${source.paused() || ended ? 'off' : 'on'}`;
  $('live-label').textContent = ended ? 'Captions' : source.paused() ? 'Paused' : 'Live captions';
  $('pause').textContent = source.paused() ? 'Resume' : 'Pause';
  // Nothing left to play once a recording has ended.
  $('pause').hidden = source.kind !== 'file' || ended;
}
window.setInterval(() => {
  if (!$('live').hidden) {
    renderTicker();
    if (held) renderPanel();
  }
}, 250);

/* ---------------- actions ---------------- */

function backtrack(at = source?.now() ?? 0, focusId: number | null = null) {
  if (!source) return;
  held = { at, focusId, auto: focusId === null };
  log.push({ t: performance.now(), event: 'backtrack', detail: { at } });
  renderLive();
}

function release() {
  held = null;
  stopPcm();
  renderLive();
}

function pin() {
  if (!source) return;
  if (held) {
    if (held.focusId === null) return;
    held.auto = false;
    const card = buildCards(buffer.sentences, pins).find((c) => c.sentenceId === held!.focusId);
    if (card) {
      // Second press on a pinned sentence removes its pins.
      pins = pins.filter((p) => !card.pinnedAt.includes(p.at));
      toast('Pin removed');
    } else {
      pins.push({ id: nextPinId++, at: held.at, sentenceId: held.focusId });
      toast('Pinned. It will be on your review cards.');
    }
  } else {
    const at = source.now();
    pins.push({ id: nextPinId++, at });
    const s = missedSentence(buffer.sentences, at);
    toast(s && buffer.covered >= at - 2 ? `Pinned at ${clock(at)}` : `Pinned at ${clock(at)}. The sentence will attach when it is written.`);
  }
  log.push({ t: performance.now(), event: 'pin', detail: { at: held?.at ?? source.now(), sentenceId: held?.focusId } });
  renderLive();
  persistSoon();
}

function moveFocus(step: number) {
  if (!held) return;
  const v = backtrackView(buffer.sentences, held.at, buffer.covered);
  const i = v.sentences.findIndex((s) => s.id === held!.focusId);
  const next = v.sentences[Math.min(v.sentences.length - 1, Math.max(0, i + step))];
  if (next) {
    held.focusId = next.id;
    held.auto = false;
  }
  renderLive();
}

async function hearAgain(s?: Sentence | { start: number; end: number }) {
  const target = s ?? buffer.sentences.find((x) => x.id === held?.focusId);
  if (!target || !source) return;
  const wasPlaying = source.kind === 'file' && !source.paused() && !ended;
  if (wasPlaying) source.pause();
  log.push({ t: performance.now(), event: 'hear', detail: { start: target.start, end: target.end } });
  await playPcm(source.slice(Math.max(0, target.start - 0.2), target.end + 0.3), 0.9);
  if (wasPlaying && !ended) source.resume();
}

function finish() {
  if (!source || !session) return;
  if (!ended) finishAudio();
  source.stop();
  stopPcm();
  void persist();
  showReview();
}

/* ---------------- review ---------------- */

let reviewCards: ReviewCard[] = [];
const notes = new Map<number, string>();

function showReview() {
  if (!session) return;
  reviewCards = buildCards(buffer.sentences, pins);
  $<HTMLInputElement>('title').value = session.title;
  $('review-meta').textContent = `${buffer.sentences.length} sentences · ${clock(buffer.sentences.at(-1)?.end ?? 0)} of speech · ${reviewCards.length} review card${reviewCards.length === 1 ? '' : 's'}${results.size ? ' · writing the last few seconds…' : ''}`;
  $('cards').innerHTML = reviewCards
    .map(
      (c, i) => `<li class="card" style="--i:${i}" data-id="${c.sentenceId}">
        <div class="card-top"><span class="chip yellow">At ${clock(c.start)}</span>${c.pinnedAt.length > 1 ? `<span class="chip">Pinned ${c.pinnedAt.length} times</span>` : ''}<span class="grow"></span>
        ${source && session!.hasAudio ? `<button class="ghost small" data-hear="${i}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10v4h4l5 4V6L8 10H4Z" /><path d="M16 9a4 4 0 0 1 0 6" /></svg>Hear it</button>` : ''}
        <button class="ghost small" data-remove="${i}">Remove</button></div>
        <blockquote>${esc(c.text)}</blockquote>
        ${c.before.length ? `<p class="ctx"><b>Before</b>${esc(c.before.join(' '))}</p>` : ''}
        ${c.after.length ? `<p class="ctx"><b>After</b>${esc(c.after.join(' '))}</p>` : ''}
        <textarea rows="1" placeholder="Your question for the teacher (optional)" data-note="${c.sentenceId}">${esc(notes.get(c.sentenceId) ?? '')}</textarea>
      </li>`,
    )
    .join('');
  $('cards-empty').hidden = reviewCards.length > 0;
  $('full').innerHTML = buffer.sentences.map((s) => `<p><time>${clock(s.start)}</time>${esc(s.text)}</p>`).join('');
  show('review');
}

function markdown(): string {
  const md = cardsToMarkdown($<HTMLInputElement>('title').value || 'Lecture', new Date(session?.createdAt ?? Date.now()), reviewCards);
  // Put the student's own questions under "My question:".
  let i = 0;
  return md.replace(/My question:\n\n/g, () => {
    const note = notes.get(reviewCards[i++]?.sentenceId)?.trim();
    return note ? `My question: ${note}\n\n` : 'My question:\n\n';
  });
}

async function renderPast() {
  const list = await listSessions().catch(() => []);
  $('past').hidden = list.length === 0;
  $('past-list').innerHTML = list
    .slice(0, 8)
    .map(
      (s) =>
        `<li><div><strong>${esc(s.title)}</strong><br><span>${new Date(s.createdAt).toLocaleString()} · ${s.sentences.length} sentences · ${buildCards(s.sentences, s.pins).length} cards</span></div>
        <div><button class="secondary" data-open="${s.id}">Open review</button> <button class="ghost" data-delete="${s.id}">Delete</button></div></li>`,
    )
    .join('');
}

async function openPast(id: string) {
  const s = (await listSessions()).find((x) => x.id === id);
  if (!s) return;
  source?.stop();
  source = null;
  buffer = TranscriptBuffer.from(s);
  pins = s.pins;
  session = { id: s.id, title: s.title, createdAt: s.createdAt, kind: s.source, hasAudio: false };
  ended = true;
  showReview();
}

/* ---------------- wiring ---------------- */

function wire() {
  $('start-demo').addEventListener('click', () => void start('demo'));
  $('start-mic').addEventListener('click', () => void start('mic'));
  $<HTMLInputElement>('start-file').addEventListener('change', (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) void start('file', f);
    (e.target as HTMLInputElement).value = '';
  });
  $('backtrack').addEventListener('click', () => backtrack());
  $('pin').addEventListener('click', pin);
  $('pin-held').addEventListener('click', pin);
  $('hear').addEventListener('click', () => void hearAgain());
  $('panel-close').addEventListener('click', release);
  $('pause').addEventListener('click', () => {
    if (!source) return;
    if (source.paused()) source.resume();
    else source.pause();
    renderTicker();
  });
  $('finish').addEventListener('click', finish);
  $('stream').addEventListener('click', (e) => {
    const li = (e.target as HTMLElement).closest('li');
    if (!li) return;
    const s = buffer.sentences.find((x) => x.id === Number(li.dataset.id));
    if (s) backtrack(s.end + 0.5, s.id);
  });
  $('stream').addEventListener('scroll', () => {
    const el = $('stream');
    followStream = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    $('jump').hidden = followStream;
  });
  $('jump').addEventListener('click', () => {
    followStream = true;
    $('stream').scrollTop = $('stream').scrollHeight;
  });
  $('held').addEventListener('click', (e) => {
    const li = (e.target as HTMLElement).closest('li');
    if (li && held) {
      held.focusId = Number(li.dataset.id);
      held.auto = false;
      renderLive();
    }
  });

  $('cards').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (!b) return;
    if (b.dataset.hear) void hearAgain(reviewCards[Number(b.dataset.hear)]);
    if (b.dataset.remove) {
      const c = reviewCards[Number(b.dataset.remove)];
      pins = pins.filter((p) => !c.pinnedAt.includes(p.at));
      void persist();
      showReview();
    }
  });
  $('cards').addEventListener('input', (e) => {
    const t = e.target as HTMLTextAreaElement;
    if (t.dataset.note) notes.set(Number(t.dataset.note), t.value);
  });
  $<HTMLInputElement>('title').addEventListener('change', (e) => {
    if (session) session.title = (e.target as HTMLInputElement).value;
    void persist();
  });
  $('download').addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([markdown()], { type: 'text/markdown' }));
    a.download = `${($<HTMLInputElement>('title').value || 'lecture').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').toLowerCase()}-review.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('copy').addEventListener('click', async () => {
    await navigator.clipboard.writeText(markdown());
    $('copy').textContent = 'Copied';
    setTimeout(() => ($('copy').textContent = 'Copy'), 1500);
  });
  $('new').addEventListener('click', () => {
    source?.stop();
    source = null;
    session = null;
    $('loading').hidden = true;
    show('start');
  });
  $('past-list').addEventListener('click', async (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (b?.dataset.open) await openPast(b.dataset.open);
    if (b?.dataset.delete) {
      await deleteSession(b.dataset.delete);
      void renderPast();
    }
  });

  document.addEventListener('keydown', (e) => {
    if ($('live').hidden || e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || $<HTMLDialogElement>('settings').open) return;
    const key = e.key.toLowerCase();
    if (key === ' ') {
      e.preventDefault();
      backtrack();
    } else if (key === 'p') pin();
    else if (key === 'escape') release();
    else if (key === 'r') void hearAgain();
    else if (key === 'arrowup' && held) {
      e.preventDefault();
      moveFocus(-1);
    } else if (key === 'arrowdown' && held) {
      e.preventDefault();
      moveFocus(1);
    }
  });
}

initSettings();
wire();
show('start');
