// What to show when the student presses Backtrack, and how a confusion pin becomes a review card.
import type { Sentence } from './transcript';

/** People press a key about a second after they notice they lost the thread. */
export const REACTION_SECONDS = 1.5;
export const LOOKBACK_SECONDS = 20;

export interface BacktrackView {
  /** Time of the key press. */
  at: number;
  /** Sentences that overlap [at - lookback, at]. */
  sentences: Sentence[];
  /** The sentence the student most likely missed. */
  focusId: number | null;
  /** True when audio before the key press has not been transcribed yet. */
  pending: boolean;
}

/** The sentence that was being spoken just before time t (allowing for reaction time). */
export function missedSentence(sentences: Sentence[], t: number, reaction = REACTION_SECONDS): Sentence | undefined {
  const target = Math.max(0, t - reaction);
  let found: Sentence | undefined;
  for (const s of sentences) {
    if (s.start <= target) found = s;
    else break;
  }
  return found ?? sentences.find((s) => s.start <= t);
}

export function backtrackView(
  sentences: Sentence[],
  at: number,
  covered: number,
  lookback = LOOKBACK_SECONDS,
): BacktrackView {
  const from = at - lookback;
  const inWindow = sentences.filter((s) => s.end > from && s.start < at);
  const focus = missedSentence(inWindow, at);
  return {
    at,
    sentences: inWindow,
    focusId: focus ? focus.id : null,
    pending: covered < at - 0.25,
  };
}

export interface Pin {
  id: number;
  at: number;
  /** Set when the student pinned a sentence picked in the Backtrack panel rather than "right now". */
  sentenceId?: number;
}

export interface ReviewCard {
  /** Sentence id the card is about. */
  sentenceId: number;
  /** Time of the sentence start (for jumping back to the audio). */
  start: number;
  end: number;
  text: string;
  before: string[];
  after: string[];
  /** Pin times that landed on this sentence (pressing twice = more confused). */
  pinnedAt: number[];
}

/**
 * One card per sentence that got at least one pin, in lecture order.
 * Pins that land on audio not yet transcribed are left out (they come back once it is).
 */
export function buildCards(sentences: Sentence[], pins: Pin[], context = 1): ReviewCard[] {
  const byId = new Map<number, ReviewCard>();
  for (const pin of [...pins].sort((a, b) => a.at - b.at)) {
    const s = pin.sentenceId !== undefined ? sentences.find((x) => x.id === pin.sentenceId) : missedSentence(sentences, pin.at);
    if (!s) continue;
    const card = byId.get(s.id);
    if (card) {
      card.pinnedAt.push(pin.at);
      continue;
    }
    const i = sentences.indexOf(s);
    byId.set(s.id, {
      sentenceId: s.id,
      start: s.start,
      end: s.end,
      text: s.text,
      before: sentences.slice(Math.max(0, i - context), i).map((x) => x.text),
      after: sentences.slice(i + 1, i + 1 + context).map((x) => x.text),
      pinnedAt: [pin.at],
    });
  }
  return [...byId.values()].sort((a, b) => a.start - b.start);
}

export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function cardsToMarkdown(title: string, date: Date, cards: ReviewCard[]): string {
  const day = date.toISOString().slice(0, 10);
  const lines = [`# ${title}`, '', `Review cards from Backtrack, ${day}. ${cards.length} confusing moment${cards.length === 1 ? '' : 's'}.`, ''];
  cards.forEach((c, n) => {
    const times = c.pinnedAt.length > 1 ? ` (pinned ${c.pinnedAt.length} times)` : '';
    lines.push(`## ${n + 1}. At ${clock(c.start)}${times}`, '');
    lines.push(`> ${c.text}`, '');
    if (c.before.length) lines.push(`Before: ${c.before.join(' ')}`, '');
    if (c.after.length) lines.push(`After: ${c.after.join(' ')}`, '');
    lines.push('My question:', '', '');
  });
  return lines.join('\n');
}
