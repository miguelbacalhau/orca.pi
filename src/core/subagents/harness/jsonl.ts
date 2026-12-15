/**
 * Splits a JSONL stream into parsed events. Lines end at LF only. Blank and
 * malformed lines are skipped, so schema drift degrades the trace instead of
 * breaking the spawn.
 */
export interface JsonlReader {
  /** Feed a raw chunk; returns the events of the complete lines it finished. */
  feed(chunk: string): unknown[];
  /** Drain a trailing unterminated line at stream end. Idempotent. */
  flush(): unknown[];
}

/** The event on one JSONL line, or undefined for a blank or malformed one. */
function parseLine(rawLine: string): unknown {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  if (line.trim() === "") return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function createJsonlReader(): JsonlReader {
  let buffer = "";
  const parsed = (lines: string[]): unknown[] =>
    lines.map(parseLine).filter((event) => event !== undefined);
  return {
    feed(chunk) {
      buffer += chunk;
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      return parsed(parts);
    },
    flush() {
      if (buffer === "") return [];
      const line = buffer;
      buffer = "";
      return parsed([line]);
    },
  };
}
