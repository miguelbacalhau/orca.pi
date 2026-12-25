import { stripVTControlCharacters } from "node:util";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { plainText } from "../layout/api.ts";

/** A block of a reply, as far as a thought is read from it. */
interface Block {
  type: string;
  thinking?: unknown;
}

/** The marks Markdown puts before a line that is a title or a list item, and around one. */
const BEFORE = new Set("#>*_`~- ");
const AFTER = new Set("*_`~ ");
/** What stands in a thinking's place once it was cut for its size. */
const CUT = /^… \[truncated, .* total\]$/;

/** `line`, whose whitespace is single spaces, without the marks around it: one pass from either end. */
function unmarked(line: string): string {
  let from = 0;
  let to = line.length;
  while (from < to && BEFORE.has(line[from] ?? "")) from++;
  while (to > from && AFTER.has(line[to - 1] ?? "")) to--;
  return line.slice(from, to);
}

/**
 * What the model thinks right now, on one line: the last line of the last
 * thinking of `content` that says something, without Markdown's marks and
 * safe to draw. Undefined when it has thought nothing yet.
 */
export function currentThought(
  content: readonly unknown[],
): string | undefined {
  for (let index = content.length - 1; index >= 0; index--) {
    const block = content[index] as Block | null | undefined;
    if (block?.type !== "thinking" || typeof block.thinking !== "string")
      continue;
    const line = lastLine(block.thinking);
    if (line) return line;
  }
  return undefined;
}

/** The most of a thinking that is read for its last line. */
const TAIL = 4096;

function lastLine(thinking: string): string {
  const lines = thinking.slice(-TAIL).split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    const whole = plainText(lines[index] ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (CUT.test(whole)) continue;
    const line = unmarked(whole)
      .replace(/`|\*\*/g, "")
      .trim();
    if (line) return line;
  }
  return "";
}

/** `thought`, which is plain text, on one row of `width` columns. */
export const fitThought = (thought: string, width: number): string =>
  // Without the resets the cut puts around its mark: the line has its own color.
  stripVTControlCharacters(truncateToWidth(thought, Math.max(1, width), "…"));
