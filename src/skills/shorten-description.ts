// The --shorten-description rule of the Hermes skill bridge (chat-ops spec §9):
// agy's loader accepts a description of 10–200 characters and drops a longer
// one, while Hermes descriptions are routinely longer. Before validation an
// over-long description is replaced by the whole sentences from its start that
// fit in the limit; when even the first sentence does not fit, the text is cut
// at the last space of the first 200 characters and ends in `…`. The result is
// always 10–200 characters (JavaScript string length, the measure the loader
// uses). Pure and deterministic: no I/O, no model call.

import { DESCRIPTION_MAX_CHARS, DESCRIPTION_MIN_CHARS } from "./store";

const TERMINATORS = ".!?";
const CLOSING = new Set(['"', "'", "”", "’", "»", ")", "]"]);
const ELLIPSIS = "…";

/**
 * Splits `text` into sentences. A sentence ends at a run of `.`, `!`, `?`
 * (optionally followed by closing quotes or brackets — `"”’»)]` — so a
 * terminator inside a quoted trigger keeps its quote) when that run is followed
 * by whitespace or by the end of the text AND the next non-whitespace character
 * is not a lowercase letter: `3.14`, `example.com` and `e.g. this` do not
 * end a sentence, `see docs. Then` and `«без бренда». NOT for` do. The
 * terminators stay part of their sentence; every sentence is trimmed; a text
 * without a boundary is one sentence; blank input gives `[]`.
 */
export function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  const trimmed = text.trim();
  if (trimmed.length === 0) return sentences;
  let start = 0;
  let i = 0;
  while (i < trimmed.length) {
    if (!TERMINATORS.includes(trimmed[i]!)) {
      i++;
      continue;
    }
    let end = i;
    while (end < trimmed.length && TERMINATORS.includes(trimmed[end]!)) end++;
    while (end < trimmed.length && CLOSING.has(trimmed[end]!)) end++;
    if (end >= trimmed.length) break;
    if (!/\s/.test(trimmed[end]!)) {
      // A terminator glued to the next character (a decimal, a domain): not a boundary.
      i = end;
      continue;
    }
    let next = end;
    while (next < trimmed.length && /\s/.test(trimmed[next]!)) next++;
    if (next < trimmed.length && /\p{Ll}/u.test(trimmed[next]!)) {
      // "e.g. this": the terminator belongs to an abbreviation, the sentence goes on.
      i = end;
      continue;
    }
    sentences.push(trimmed.slice(start, end).trimEnd());
    start = next;
    i = next;
  }
  const rest = trimmed.slice(start).trimEnd();
  if (rest.length > 0) sentences.push(rest);
  return sentences;
}

/**
 * `description` shortened to at most `maxChars` characters (default
 * DESCRIPTION_MAX_CHARS). A description that already fits is returned trimmed
 * with every whitespace run collapsed to one space. A longer one keeps whole
 * sentences from the start while they fit; when the kept text would be under
 * DESCRIPTION_MIN_CHARS (the first sentence is too long, or too short to stand
 * alone), the text is cut at the last space of its first `maxChars` characters
 * and `…` is appended — one character shorter when there is no such space.
 */
export function shortenDescription(description: string, maxChars: number = DESCRIPTION_MAX_CHARS): string {
  const text = description.trim().replace(/\s+/g, " ");
  if (text.length <= maxChars) return text;
  let kept = "";
  for (const sentence of splitSentences(text)) {
    const candidate = kept.length === 0 ? sentence : `${kept} ${sentence}`;
    if (candidate.length > maxChars) break;
    kept = candidate;
  }
  if (kept.length >= DESCRIPTION_MIN_CHARS) return kept;
  const head = text.slice(0, maxChars);
  const cutAt = head.lastIndexOf(" ");
  const base = cutAt >= DESCRIPTION_MIN_CHARS ? head.slice(0, cutAt) : text.slice(0, maxChars - 1);
  return `${base.trimEnd()}${ELLIPSIS}`;
}
