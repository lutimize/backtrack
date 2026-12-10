import { describe, expect, it } from 'vitest';
import { TranscriptBuffer, MAX_SENTENCE_SECONDS } from '../src/core/transcript';
import { backtrackView, buildCards, cardsToMarkdown, clock, missedSentence } from '../src/core/backtrack';
import { Chunker, quietestCut, SAMPLE_RATE, trailingPause } from '../src/core/chunker';

const tone = (seconds: number, amp = 0.3) => {
  const x = new Float32Array(Math.round(seconds * SAMPLE_RATE));
  for (let i = 0; i < x.length; i++) x[i] = amp * Math.sin((2 * Math.PI * 220 * i) / SAMPLE_RATE);
  return x;
};
const silence = (seconds: number) => new Float32Array(Math.round(seconds * SAMPLE_RATE));
const join = (...parts: Float32Array[]) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

describe('TranscriptBuffer', () => {
  it('joins fragments into sentences across windows', () => {
    const b = new TranscriptBuffer();
    b.append([{ text: ' And now, my boys and girls,', start: 0, end: 2 }], 4);
    expect(b.sentences).toHaveLength(1);
    expect(b.sentences[0].closed).toBe(false);
    b.append([{ text: ' I must first tell you of what candles are made.', start: 4, end: 7 }], 8);
    expect(b.sentences).toHaveLength(1);
    expect(b.sentences[0]).toMatchObject({
      text: 'And now, my boys and girls, I must first tell you of what candles are made.',
      start: 0,
      end: 7,
      closed: true,
    });
    expect(b.covered).toBe(8);
  });

  it('splits a fragment that holds two sentence ends and shares its time by length', () => {
    const b = new TranscriptBuffer();
    b.append([{ text: 'Some are great curiosities. I have here some bits of timber.', start: 10, end: 16 }]);
    expect(b.sentences.map((s) => s.text)).toEqual(['Some are great curiosities.', 'I have here some bits of timber.']);
    expect(b.sentences[0].start).toBe(10);
    expect(b.sentences[0].end).toBeCloseTo(10 + (6 * 27) / 59, 5);
    expect(b.sentences[1].end).toBe(16);
  });

  it('keeps the open tail open and continues it with the next fragment', () => {
    const b = new TranscriptBuffer();
    b.append([{ text: 'They are made of cotton. Then re-dipped', start: 0, end: 5 }]);
    b.append([{ text: 'until there is tallow around it.', start: 5, end: 8 }]);
    expect(b.sentences.map((s) => s.text)).toEqual(['They are made of cotton.', 'Then re-dipped until there is tallow around it.']);
  });

  it('closes a run-on sentence that never ends', () => {
    const b = new TranscriptBuffer();
    b.append([{ text: 'and the fuel provided', start: 0, end: 10 }]);
    b.append([{ text: 'and the means of bringing it', start: 10, end: MAX_SENTENCE_SECONDS + 1 }]);
    expect(b.sentences[0].closed).toBe(true);
    b.append([{ text: 'heat and light.', start: 26, end: 28 }]);
    expect(b.sentences).toHaveLength(2);
  });

  it('drops Whisper non-speech tags', () => {
    const b = new TranscriptBuffer();
    b.append([
      { text: ' [BLANK_AUDIO]', start: 0, end: 3 },
      { text: ' (coughing)', start: 3, end: 4 },
      { text: ' Hello.', start: 4, end: 5 },
    ]);
    expect(b.sentences.map((s) => s.text)).toEqual(['Hello.']);
  });

  it('survives a save and load', () => {
    const b = new TranscriptBuffer();
    b.append([{ text: 'One. Two.', start: 0, end: 2 }], 3);
    const c = TranscriptBuffer.from(JSON.parse(JSON.stringify(b)));
    c.append([{ text: 'Three.', start: 3, end: 4 }]);
    expect(c.sentences.map((s) => s.id)).toEqual([1, 2, 3]);
  });
});

const lecture = () => {
  const b = new TranscriptBuffer();
  b.append(
    [
      { text: 'And now, my boys and girls, I must first tell you of what candles are made.', start: 0, end: 6 },
      { text: 'Some are great curiosities.', start: 6, end: 8.5 },
      { text: 'I have here some bits of timber, branches of trees particularly famous for their burning.', start: 8.5, end: 15 },
      { text: 'Here are a couple of candles commonly called dips.', start: 68, end: 77 },
      { text: 'They are made of lengths of cotton dipped into melted tallow.', start: 77, end: 85 },
    ],
    85,
  );
  return b;
};

describe('backtrack', () => {
  it('focuses the sentence spoken just before the key press, allowing reaction time', () => {
    const s = lecture().sentences;
    // Pressed 0.5 s into "I have here..." -> the student most likely missed "Some are great curiosities."
    expect(missedSentence(s, 9)?.text).toBe('Some are great curiosities.');
    // Pressed well inside a sentence -> that sentence.
    expect(missedSentence(s, 12)?.text).toMatch(/^I have here/);
  });

  it('shows the last 20 seconds and marks the focus', () => {
    const b = lecture();
    const v = backtrackView(b.sentences, 16, b.covered);
    expect(v.sentences.map((s) => s.id)).toEqual([1, 2, 3]);
    expect(v.focusId).toBe(3);
    expect(v.pending).toBe(false);
  });

  it('excludes sentences that ended before the look-back window', () => {
    const b = lecture();
    const v = backtrackView(b.sentences, 84, b.covered);
    expect(v.sentences.map((s) => s.id)).toEqual([4, 5]);
  });

  it('reports pending when the press is ahead of the transcription', () => {
    const b = lecture();
    expect(backtrackView(b.sentences, 90, b.covered).pending).toBe(true);
  });
});

describe('pins to review cards', () => {
  it('makes one card per pinned sentence with one sentence of context each side', () => {
    const s = lecture().sentences;
    const cards = buildCards(s, [{ id: 1, at: 80 }]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      text: 'They are made of lengths of cotton dipped into melted tallow.',
      before: ['Here are a couple of candles commonly called dips.'],
      after: [],
      start: 77,
      pinnedAt: [80],
    });
  });

  it('merges pins on the same sentence and sorts cards by lecture time', () => {
    const s = lecture().sentences;
    const cards = buildCards(s, [
      { id: 1, at: 82 },
      { id: 2, at: 12 },
      { id: 3, at: 80 },
    ]);
    expect(cards.map((c) => c.sentenceId)).toEqual([3, 5]);
    expect(cards[1].pinnedAt).toEqual([80, 82]);
  });

  it('uses the sentence picked in the Backtrack panel when the pin names one', () => {
    const s = lecture().sentences;
    const cards = buildCards(s, [{ id: 1, at: 16, sentenceId: 2 }]);
    expect(cards.map((c) => c.text)).toEqual(['Some are great curiosities.']);
  });

  it('ignores pins before any speech', () => {
    const b = new TranscriptBuffer();
    b.append([{ text: 'Late start.', start: 30, end: 32 }]);
    expect(buildCards(b.sentences, [{ id: 1, at: 5 }])).toEqual([]);
  });

  it('exports Markdown with timestamps, context and a space for the question', () => {
    const s = lecture().sentences;
    const md = cardsToMarkdown('Candles, lecture 1', new Date('2026-12-11T10:00:00Z'), buildCards(s, [{ id: 1, at: 80 }, { id: 2, at: 81 }]));
    expect(md).toContain('# Candles, lecture 1');
    expect(md).toContain('1 confusing moment.');
    expect(md).toContain('## 1. At 1:17 (pinned 2 times)');
    expect(md).toContain('> They are made of lengths of cotton dipped into melted tallow.');
    expect(md).toContain('Before: Here are a couple of candles commonly called dips.');
    expect(md).toContain('My question:');
  });

  it('formats clock times', () => {
    expect(clock(0)).toBe('0:00');
    expect(clock(77.9)).toBe('1:17');
    expect(clock(3725)).toBe('1:02:05');
  });
});

describe('Chunker', () => {
  it('cuts at the quiet gap instead of the middle of speech', () => {
    const x = join(tone(5), silence(0.3), tone(6));
    const cut = quietestCut(x, 4, 10) / SAMPLE_RATE;
    expect(cut).toBeGreaterThan(5);
    expect(cut).toBeLessThan(5.3);
  });

  it('measures a trailing pause', () => {
    expect(trailingPause(join(tone(3), silence(0.6)))).toBeCloseTo(0.6, 1);
    expect(trailingPause(tone(3))).toBe(0);
  });

  it('emits a window early when the speaker pauses, and keeps absolute times', () => {
    const c = new Chunker({ minSeconds: 4, maxSeconds: 10, pauseSeconds: 0.45 });
    expect(c.push(tone(4.5))).toEqual([]);
    const [w] = c.push(silence(0.5));
    expect(w.start).toBe(0);
    expect(w.samples.length / SAMPLE_RATE).toBeGreaterThan(4.5);
    expect(w.silent).toBe(false);
    const [w2] = c.push(join(tone(9), silence(0.2), tone(3)));
    expect(w2.start).toBeCloseTo(w.samples.length / SAMPLE_RATE, 6);
  });

  it('ends a full window at the short gap between words, not at the maximum length', () => {
    const c = new Chunker({ minSeconds: 4, maxSeconds: 10, pauseSeconds: 0.45 });
    const [w] = c.push(join(tone(7), silence(0.3), tone(5)));
    const len = w.samples.length / SAMPLE_RATE;
    expect(len).toBeGreaterThan(7);
    expect(len).toBeLessThan(7.3);
  });

  it('never lets a window grow past the maximum', () => {
    const c = new Chunker({ minSeconds: 4, maxSeconds: 10 });
    const ws = c.push(tone(25));
    expect(ws.length).toBeGreaterThanOrEqual(2);
    for (const w of ws) expect(w.samples.length / SAMPLE_RATE).toBeLessThanOrEqual(10);
    const rest = c.flush();
    const total = ws.reduce((n, w) => n + w.samples.length, 0) + (rest?.samples.length ?? 0);
    expect(total).toBe(25 * SAMPLE_RATE);
  });

  it('marks silent windows so the model is not asked to hallucinate', () => {
    const c = new Chunker();
    const [w] = c.push(silence(11));
    expect(w.silent).toBe(true);
  });
});
