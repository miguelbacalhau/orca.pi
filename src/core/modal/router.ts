import type { ModeDefinition } from "./types.ts";

/** What the editor should do with one keystroke received in normal mode. */
export type NormalAction =
  | { kind: "enter"; mode: string }
  | { kind: "passthrough" }
  | { kind: "swallow" };

const ESC = "\x1b";

/**
 * Bracketed-paste start marker. Pi-tui's terminal layer re-wraps every paste
 * with these markers before `handleInput` sees it, so one `includes` check
 * identifies pasted data wherever the marker lands in the chunk.
 */
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;

/**
 * What was pasted in `data`, without the markers; undefined when it is no
 * paste. Pi-tui hands a paste on whole, however many chunks the terminal
 * sent it in, so one without its end marker is taken up to the chunk's end.
 */
export function pasteOf(data: string): string | undefined {
  const start = data.indexOf(PASTE_START);
  if (start === -1) return undefined;
  const from = start + PASTE_START.length;
  const end = data.indexOf(PASTE_END, from);
  return data.slice(from, end === -1 ? undefined : end);
}

/**
 * A paste with its control characters as themselves: some terminals (tmux
 * with `extended-keys-format csi-u`) send one inside a paste as the key
 * `ctrl` and a letter, as Pi's own editor knows (`handlePaste`).
 */
function decoded(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: what a terminal sends
  return text.replace(/\x1b\[(\d+);5u/g, (match, code) => {
    const point = Number(code);
    if (point >= 97 && point <= 122) return String.fromCharCode(point - 96);
    if (point >= 65 && point <= 90) return String.fromCharCode(point - 64);
    return match;
  });
}

/**
 * The one line that begins with `/` which `pasted` is, for the command
 * line: the one line break after it that a copied line has is none of it. Several
 * lines, or one that begins otherwise, are text for the draft.
 */
export function pastedCommand(pasted: string): boolean {
  const line = decoded(pasted).replace(
    /(?:\r\n|[\r\n\u0085\u2028\u2029])$/,
    "",
  );
  return !/[\r\n\u0085\u2028\u2029]/.test(line) && line.startsWith("/");
}

/**
 * A paste as one line of typed text: each line break and tab is a space,
 * and every escape sequence, with what it carries, and other control
 * character is gone.
 */
export function pastedLine(text: string): string {
  return (
    decoded(text)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: what a terminal sends
      .replace(/\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: what a terminal sends
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: what a terminal sends
      .replace(/\x1b[ -/]*[0-~]/g, "")
      .replace(/\r\n|[\r\n\t\u0085\u2028\u2029]/g, " ")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: what a terminal sends
      .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
  );
}

/** DEL is a control key (backspace), not text, despite sorting above space. */
const DEL = 127;

function isPrintableCode(code: number): boolean {
  return code >= 32 && code !== DEL;
}

function hasPrintable(data: string): boolean {
  for (let i = 0; i < data.length; i++) {
    if (isPrintableCode(data.charCodeAt(i))) return true;
  }
  return false;
}

/**
 * Classify one chunk of raw input for normal mode. The invariant is a
 * text-proof normal mode: nothing that could insert text reaches the stock
 * editor, so only control chars and non-paste escape sequences pass through
 * (keeping app keybindings alive).
 *
 * Rules, in order: pasted data is swallowed here, since the editor takes a
 * paste before it asks (`pasteOf`); a single printable matching a
 * registered entry key enters that mode; a non-paste escape sequence or a
 * chunk carrying no printable at all passes through; everything else —
 * unmapped chars, multi-char printable runs, surrogate pairs, and chunks
 * mixing printables with control chars — is swallowed. Mixed chunks must be
 * swallowed too: pi-tui's editor inserts a whole chunk verbatim whenever its
 * first code unit is printable (`editor.js` lines 738-740), so passing one on
 * would put text in the buffer.
 */
export function routeNormal(
  data: string,
  modeForKey: (key: string) => ModeDefinition | undefined,
): NormalAction {
  if (data.includes(PASTE_START)) return { kind: "swallow" };

  if (data.length === 1 && isPrintableCode(data.charCodeAt(0))) {
    const def = modeForKey(data);
    return def === undefined
      ? { kind: "swallow" }
      : { kind: "enter", mode: def.name };
  }

  if (data.startsWith(ESC) || !hasPrintable(data)) {
    return { kind: "passthrough" };
  }

  return { kind: "swallow" };
}
