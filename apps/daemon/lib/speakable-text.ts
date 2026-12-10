/** One caption-sized piece of a reply. A stand-in is shown but never spoken. */
export interface Speakable {
  text: string;
  spoken: boolean;
}

const CODE_STAND_IN = "(code in the Thread)";
const TABLE_STAND_IN = "(table in the Thread)";
const LINK_STAND_IN = "(link in the Thread)";

const ABBREVIATIONS = new Set([
  "dr",
  "dott",
  "dott.ssa",
  "sig",
  "sig.ra",
  "sig.na",
  "mr",
  "mrs",
  "ms",
  "prof",
  "prof.ssa",
  "ing",
  "avv",
  "arch",
  "sr",
  "jr",
  "st",
  "vs",
  "cfr",
  "fig",
  "pag",
  "pagg",
  "tel",
  "art",
  "ca",
  "approx",
  "e.g",
  "i.e",
  "es",
  "ecc",
  "etc",
  "n",
  "no",
  "p",
  "pp",
  "vol",
  "cap",
  "sez",
  "ore",
]);

const TERMINATOR = /[.!?…]+["'”’)\]»]*$/u;

function stripInline(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__|~~)/g, "")
    .replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=$|[\s).,;:!?])/g, "$1$2")
    .replace(/(^|[\s(])_([^_\s][^_]*?)_(?=$|[\s).,;:!?])/g, "$1$2")
    .replace(/<\/?[a-z][^>]*>/gi, "");
}

function endsSentence(token: string, nextToken: string | undefined): boolean {
  if (!TERMINATOR.test(token)) return false;
  const bare = token.replace(/["'”’)\]»]+$/u, "");
  if (!/[.]$/.test(bare) || /[!?…]$/u.test(bare)) return true;
  const word = bare.slice(0, -1).replace(/^["'“‘([«]+/u, "");
  if (ABBREVIATIONS.has(word.toLowerCase())) return false;
  // Initials such as "J." and dotted forms such as "U.S." or "e.g."
  if (/^(\p{L}\.)*\p{L}$/u.test(word) && word.length <= 3 && /\p{Lu}|\./u.test(word)) return false;
  // "3." before a lower-case word is an ordinal or list number, not a sentence end.
  if (/^\d+$/.test(word) && nextToken !== undefined && /^\p{Ll}/u.test(nextToken)) return false;
  return true;
}

function isUrl(token: string): boolean {
  return /^[("'<[]*(https?:\/\/|www\.)\S*$/i.test(token);
}

function hasContent(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/**
 * Splits one paragraph (already free of block syntax) into sentences. Unless `closed`, the last
 * unfinished sentence is held back, as is a final token that might still grow.
 */
function paragraphSentences(raw: string, closed: boolean): Speakable[] {
  const text = stripInline(raw);
  const tokens = text.split(/\s+/).filter((token) => token.length > 0);
  const complete = closed || /\s$/.test(text);
  const out: Speakable[] = [];
  let buffer: string[] = [];
  const flush = (): void => {
    const sentence = buffer.join(" ").trim();
    buffer = [];
    if (hasContent(sentence)) out.push({ text: sentence, spoken: true });
  };
  for (const [index, token] of tokens.entries()) {
    const last = index === tokens.length - 1;
    if (last && !complete) break;
    if (isUrl(token)) {
      flush();
      if (out.at(-1)?.text !== LINK_STAND_IN) out.push({ text: LINK_STAND_IN, spoken: false });
      continue;
    }
    buffer.push(token);
    if (endsSentence(token, tokens[index + 1]) && (!last || complete)) flush();
  }
  if (closed) flush();
  return out;
}

/**
 * Turns a reply's Markdown into the sentences to speak. The reply may still be streaming
 * (`final` false): only sentences known to be complete are returned, and a longer text only ever
 * appends to what a shorter prefix returned.
 */
export function speakableSentences(markdown: string, final: boolean): Speakable[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  if (!final && lines.at(-1) === "") lines.pop();
  const out: Speakable[] = [];
  let paragraph: string[] = [];
  let inFence = false;
  let inTable = false;
  const flushParagraph = (closed: boolean, lastComplete: boolean): void => {
    if (paragraph.length === 0) return;
    const joined = paragraph.join(" ") + (lastComplete ? " " : "");
    paragraph = [];
    out.push(...paragraphSentences(joined, closed));
  };
  for (const [index, line] of lines.entries()) {
    const last = index === lines.length - 1;
    const lineComplete = !last || final;
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      flushParagraph(true, true);
      inTable = false;
      if (!inFence) out.push({ text: CODE_STAND_IN, spoken: false });
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (trimmed.startsWith("|")) {
      flushParagraph(true, true);
      if (!inTable) out.push({ text: TABLE_STAND_IN, spoken: false });
      inTable = true;
      continue;
    }
    inTable = false;
    if (trimmed === "") {
      flushParagraph(true, true);
      continue;
    }
    const item = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(trimmed);
    const heading = /^#{1,6}\s+(.*)$/.exec(trimmed);
    const quote = /^>\s?(.*)$/.exec(trimmed);
    if (item !== null || heading !== null) {
      flushParagraph(true, true);
      const content = (item ?? heading)?.[1] ?? "";
      out.push(...paragraphSentences(content, lineComplete));
      continue;
    }
    paragraph.push(quote === null ? trimmed : (quote[1] ?? ""));
    if (last) flushParagraph(final, lineComplete);
  }
  flushParagraph(true, true);
  return out;
}

const TRAILING_MARKUP = /^(?:\]\([^)]*\)|\*\*|__|~~|[*_`])+/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Where each of `sentences` ends in the Markdown they came from: for sentence `i`, the offset just
 * after it in `markdown` with line breaks normalised as `speakableSentences` reads them. `sentences`
 * must be what `speakableSentences` returned for `markdown` or for a prefix of it. A sentence whose
 * words cannot be found ends where the one before it did.
 */
export function sentenceEnds(markdown: string, sentences: readonly Speakable[]): number[] {
  const text = markdown.replace(/\r\n?/g, "\n");
  const ends: number[] = [];
  let cursor = 0;
  for (const sentence of sentences) {
    if (!sentence.spoken) {
      let end: number | undefined;
      if (sentence.text === CODE_STAND_IN) {
        const open = /^[ \t]*(```|~~~)[^\n]*$/m.exec(text.slice(cursor));
        if (open !== null) {
          const after = cursor + open.index + open[0].length;
          const close = /^[ \t]*(```|~~~)[^\n]*$/m.exec(text.slice(after));
          end = close === null ? text.length : after + close.index + close[0].length;
        }
      } else if (sentence.text === TABLE_STAND_IN) {
        const open = /^[ \t]*\|[^\n]*$/m.exec(text.slice(cursor));
        if (open !== null) {
          end = cursor + open.index + open[0].length;
          for (;;) {
            const next = /^\n[ \t]*\|[^\n]*/.exec(text.slice(end));
            if (next === null) break;
            end += next[0].length;
          }
        }
      } else {
        const url = /(?:https?:\/\/|www\.)[^\s)>\]"']*/i.exec(text.slice(cursor));
        if (url !== null) end = cursor + url.index + url[0].length;
      }
      cursor = end ?? cursor;
      ends.push(cursor);
      continue;
    }
    let end = cursor;
    for (const token of sentence.text.split(/\s+/).filter((part) => part.length > 0)) {
      const found = new RegExp(
        String.raw`(?<![\p{L}\p{N}])${escapeRegExp(token)}(?![\p{L}\p{N}])`,
        "u",
      ).exec(text.slice(end));
      if (found === null) continue;
      end += found.index + found[0].length;
    }
    if (end > cursor) {
      end += TRAILING_MARKUP.exec(text.slice(end))?.[0].length ?? 0;
      cursor = end;
    }
    ends.push(cursor);
  }
  return ends;
}
