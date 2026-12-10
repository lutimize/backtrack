// Turns timed Whisper fragments into sentences with start/end times.
// Times are seconds from the start of the session (or the start of the audio file).

export interface Fragment {
  text: string;
  start: number;
  end: number;
}

export interface Sentence {
  id: number;
  text: string;
  start: number;
  end: number;
  /** false while the sentence has no closing punctuation yet */
  closed: boolean;
}

const TERMINATOR = /[.?!]["')\]]*(?=\s|$)/g;
/** A run-on that never ends gets closed at a fragment boundary after this long. */
export const MAX_SENTENCE_SECONDS = 25;
export const MAX_SENTENCE_CHARS = 260;

/** Whisper artefacts that are not speech. */
const NOISE = /^\s*(\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪+)\s*$/;

export function cleanText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export class TranscriptBuffer {
  readonly sentences: Sentence[] = [];
  private nextId = 1;
  /** Time up to which audio has been transcribed. */
  covered = 0;

  /** Add fragments from one transcribed window (already shifted to absolute time). */
  append(fragments: Fragment[], windowEnd?: number): void {
    for (const f of fragments) this.addFragment(f);
    if (windowEnd !== undefined) this.covered = Math.max(this.covered, windowEnd);
  }

  private open(): Sentence | undefined {
    const last = this.sentences[this.sentences.length - 1];
    return last && !last.closed ? last : undefined;
  }

  private addFragment(f: Fragment): void {
    const text = cleanText(f.text);
    if (!text || NOISE.test(text)) return;
    const start = f.start;
    const end = Math.max(f.end, f.start);

    // Split the fragment at sentence ends; time is shared out by character position.
    const pieces: { text: string; closes: boolean }[] = [];
    let from = 0;
    for (const m of text.matchAll(TERMINATOR)) {
      const to = (m.index ?? 0) + m[0].length;
      pieces.push({ text: text.slice(from, to).trim(), closes: true });
      from = to;
    }
    const rest = text.slice(from).trim();
    if (rest) pieces.push({ text: rest, closes: false });

    const total = pieces.reduce((n, p) => n + p.text.length, 0) || 1;
    let t = start;
    for (const p of pieces) {
      if (!p.text) continue;
      const pEnd = t + ((end - start) * p.text.length) / total;
      let s = this.open();
      if (s) {
        s.text = `${s.text} ${p.text}`;
        s.end = pEnd;
      } else {
        s = { id: this.nextId++, text: p.text, start: t, end: pEnd, closed: false };
        this.sentences.push(s);
      }
      if (p.closes) s.closed = true;
      t = pEnd;
    }

    const s = this.open();
    if (s && (s.end - s.start > MAX_SENTENCE_SECONDS || s.text.length > MAX_SENTENCE_CHARS)) s.closed = true;
  }

  /** Close whatever is still open (end of file, mic stopped). */
  finish(): void {
    const s = this.open();
    if (s) s.closed = true;
  }

  /** The sentence being spoken at time t, or the last one that started before t. */
  sentenceAt(t: number): Sentence | undefined {
    let found: Sentence | undefined;
    for (const s of this.sentences) {
      if (s.start <= t) found = s;
      else break;
    }
    return found;
  }

  toJSON(): { sentences: Sentence[]; covered: number } {
    return { sentences: this.sentences, covered: this.covered };
  }

  static from(data: { sentences: Sentence[]; covered: number }): TranscriptBuffer {
    const b = new TranscriptBuffer();
    b.sentences.push(...data.sentences.map((s) => ({ ...s })));
    b.covered = data.covered;
    b.nextId = Math.max(0, ...data.sentences.map((s) => s.id)) + 1;
    return b;
  }
}
