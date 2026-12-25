import { stripVTControlCharacters } from "node:util";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { plainText } from "../layout/api.ts";

/** A block of a reply, as far as a thought is read from it. */
interface Block {
  type: string;
  thinking?: unknown;
}

/** The marks Markdown puts around a line that is a title or a list item. */
const MARKS = /^(?:[#>*_`~\s-]+)|(?:[*_`~\s]+)$/g;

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
    const line = plainText(lines[index] ?? "")
      .replace(MARKS, "")
      .replace(/`|\*\*/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (line) return line;
  }
  return "";
}

/** `thought`, which is plain text, on one row of `width` columns. */
export const fitThought = (thought: string, width: number): string =>
  // Without the resets the cut puts around its mark: the line has its own color.
  stripVTControlCharacters(truncateToWidth(thought, Math.max(1, width), "…"));
