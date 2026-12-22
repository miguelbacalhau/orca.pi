/**
 * Splits a JSONL stream into parsed events. Lines end at LF only. Blank and
 * malformed lines are skipped, so schema drift degrades the trace instead of
 * breaking the spawn; `onSkip` hears of each malformed one, and of a line
 * longer than `limit`, which is dropped while it is read and never held.
 */
export interface JsonlReader {
  /** Feed a raw chunk; returns the events of the complete lines it finished. */
  feed(chunk: string): unknown[];
  /** Drain a trailing unterminated line at stream end. Idempotent. */
  flush(): unknown[];
}

export interface JsonlOptions {
  /** The longest line, in characters; any length when omitted. */
  limit?: number;
  /** A line that is no event, by how it starts. */
  onSkip?(why: "malformed" | "too long", start: string): void;
}

/** How much of a skipped line `onSkip` gets. */
const START = 200;

export function createJsonlReader(options: JsonlOptions = {}): JsonlReader {
  const { limit = Number.POSITIVE_INFINITY, onSkip } = options;
  let buffer = "";
  /** The start of the line being dropped, which is over the limit. */
  let dropping: string | undefined;

  function add(text: string): void {
    if (dropping !== undefined) return;
    buffer += text;
    if (buffer.length <= limit) return;
    dropping = buffer.slice(0, START);
    buffer = "";
  }
  /** Ends the current line; its event, if it is one. */
  function end(): unknown[] {
    const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
    const dropped = dropping;
    buffer = "";
    dropping = undefined;
    if (dropped !== undefined) onSkip?.("too long", dropped);
    if (line.trim() === "") return [];
    try {
      return [JSON.parse(line)];
    } catch {
      onSkip?.("malformed", line.slice(0, START));
      return [];
    }
  }
  return {
    feed(chunk) {
      const events: unknown[] = [];
      let start = 0;
      for (
        let at = chunk.indexOf("\n");
        at !== -1;
        at = chunk.indexOf("\n", start)
      ) {
        add(chunk.slice(start, at));
        events.push(...end());
        start = at + 1;
      }
      add(chunk.slice(start));
      return events;
    },
    flush: end,
  };
}
