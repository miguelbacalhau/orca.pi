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
 * Rules, in order: pasted data is swallowed; a single printable matching a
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
