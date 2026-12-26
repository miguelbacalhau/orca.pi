import { plainText, wordsCapped } from "../../core/layout/api.ts";

/** How much of an excerpt is kept. */
const CAP = 300;

/** What begins a line of Markdown and is none of its words: a quote, a heading, a list item, a task. */
const LEAD = /^\s*(?:>\s*)*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?)?/;
/** The number of a list item. */
const NUMBER = /^\s*\d+[.)]\s+/;
/** Where a block of code begins or ends. */
const FENCE = /^\s*(?:```|~~~)/;
/** A question mark that ends something, so none inside an address or a name. */
const ASKS = /[?？](?=$|[\s"'”’)\]])/u;
/**
 * Between two sentences of a line whose blanks are single spaces. What it
 * looks at behind and ahead of a space is the run of marks right there, so
 * all of them together are read once.
 */
const BETWEEN = /(?<=[.!?？…]["'”’)\]]*) (?=["'“‘([]*[\p{Lu}\p{N}])/u;
/**
 * A link or an image, for its text. Neither part may hold the bracket that
 * opens it, so a text of nothing but openers is given up at each in one step.
 */
const LINK = /!?\[([^\][]*)\]\([^()]*\)/g;
/** Stands for a span of code while the marks around it are taken off: `plainText` leaves none in. */
const HELD = "\x00";

const wordy = (char: string | undefined) =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char);
const blank = (char: string | undefined) =>
  char === undefined || /\s/.test(char);

/**
 * `text` with its spans of code taken out, each as `HELD`, its number and
 * `HELD` again: what is in one is literal, whatever marks it has. A span is
 * what lies between two runs of as many backticks. One pass: each run looks
 * for its partner among the later runs of its length, never through the text.
 */
function holdCode(text: string): { held: string; code: string[] } {
  const runs: { at: number; length: number }[] = [];
  for (let at = text.indexOf("`"); at >= 0; ) {
    let end = at;
    while (text[end] === "`") end++;
    runs.push({ at, length: end - at });
    at = text.indexOf("`", end);
  }
  /** The runs of each length, in order, and how many of them are behind. */
  const alike = new Map<number, { runs: number[]; next: number }>();
  runs.forEach(({ length }, index) => {
    const same = alike.get(length) ?? { runs: [], next: 0 };
    same.runs.push(index);
    alike.set(length, same);
  });
  const code: string[] = [];
  let held = "";
  let from = 0;
  for (let index = 0; index < runs.length; index++) {
    const open = runs[index] as (typeof runs)[number];
    const same = alike.get(open.length) as { runs: number[]; next: number };
    while ((same.runs[same.next] ?? Infinity) <= index) same.next++;
    const partner = same.runs[same.next];
    if (partner === undefined) continue;
    const close = runs[partner] as (typeof runs)[number];
    held += `${text.slice(from, open.at)}${HELD}${code.length}${HELD}`;
    code.push(text.slice(open.at + open.length, close.at));
    from = close.at + close.length;
    index = partner;
  }
  return { held: held + text.slice(from), code };
}

/**
 * `text` without each pair of `mark` around something: an opening one is
 * where `opens` says, and its partner the next where `closes` does. One
 * pass: what lies between a pair is not looked at again, and once an opener
 * found no partner no later one can.
 */
function unwrap(
  text: string,
  mark: string,
  opens: (at: number) => boolean,
  closes: (at: number) => boolean,
): string {
  let out = "";
  let from = 0;
  for (let at = text.indexOf(mark); at >= 0; ) {
    if (!opens(at)) {
      at = text.indexOf(mark, at + mark.length);
      continue;
    }
    let end = text.indexOf(mark, at + mark.length + 1);
    while (end >= 0 && !closes(end)) end = text.indexOf(mark, end + 1);
    if (end < 0) break;
    out += text.slice(from, at) + text.slice(at + mark.length, end);
    from = end + mark.length;
    at = text.indexOf(mark, from);
  }
  return out + text.slice(from);
}

/** A line of Markdown as the words it shows: without its marks, a link as its text, code as it is written. */
function unmarked(line: string): string {
  const { held, code } = holdCode(line.replace(LEAD, ""));
  let text = held.replace(LINK, "$1");
  // Strong and struck: the mark twice, tight around what it holds.
  for (const mark of ["**", "__", "~~"])
    text = unwrap(
      text,
      mark,
      (at) => !blank(text[at + mark.length]),
      (at) => !blank(text[at - 1]),
    );
  // Emphasis: the mark once, and neither inside a word nor beside another.
  for (const mark of ["*", "_"]) {
    const marks = (char: string | undefined) => char === "*" || char === "_";
    const inside = (char: string | undefined) => wordy(char) || marks(char);
    const tight = (char: string | undefined) => !blank(char) && !marks(char);
    text = unwrap(
      text,
      mark,
      (at) => !inside(text[at - 1]) && tight(text[at + 1]),
      (at) => tight(text[at - 1]) && !inside(text[at + 1]),
    );
  }
  return text
    .split(HELD)
    .map((part, at) => (at % 2 === 1 ? (code[Number(part)] ?? "") : part))
    .join("")
    .replace(NUMBER, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * What a reply `said`, in a line to show for it: its last line that asks
 * something, and of that the sentence that does where it has more, else its
 * last line with words; Markdown's marks are taken off, code blocks are
 * passed over where anything else has words, and it is bounded. Empty when
 * it has no words. The work is in proportion to the reply, whatever it
 * holds: it is read as a session ends its turn, in the hub.
 *
 * This only chooses what is shown of a reply. Whether a reply needs the
 * user is never read from it or from any text: that is `needsOf`'s to say,
 * by what the session did.
 */
export function excerptOf(said: string): string {
  const words = (text: string) => /[\p{L}\p{N}]/u.test(text);
  /** The lines of `raw` that have words, as they are shown. */
  const shownOf = (raw: readonly string[]) => raw.map(unmarked).filter(words);
  let fenced = false;
  const prose: string[] = [];
  const code: string[] = [];
  for (const line of plainText(said).split("\n")) {
    if (FENCE.test(line)) fenced = !fenced;
    else (fenced ? code : prose).push(line);
  }
  let lines = shownOf(prose);
  // A block of code is read only where nothing else has a word.
  if (lines.length === 0) lines = shownOf(code);
  const asking = lines.findLast((line) => ASKS.test(line));
  const shown =
    asking
      ?.split(BETWEEN)
      .findLast((sentence) => ASKS.test(sentence))
      ?.trim() ??
    asking ??
    lines.at(-1) ??
    "";
  return wordsCapped(shown, CAP);
}
