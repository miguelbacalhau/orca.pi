/**
 * Transcribes a child pi process's `--mode json` JSONL stdout stream into
 * human-readable lines for a subagent's output file.
 *
 * The child emits one JSON session event per line. Only two things are worth
 * keeping in a human trace: the assistant's own text (verbatim) and one-line
 * markers for the tools it calls. Everything else — streaming updates, turn and
 * agent lifecycle events, malformed lines — is skipped, so schema drift degrades
 * the trace instead of breaking the spawn.
 */
export interface Transcriber {
  /** Feed a raw stdout chunk; returns rendered lines for the complete JSONL lines it contained. */
  feed(chunk: string): string[];
  /** Render one already-parsed event, for a caller that splits and parses lines itself. */
  event(event: unknown): string[];
  /** Drain a trailing unterminated line at stream end. Idempotent. */
  flush(): string[];
  /** The last assistant message's text seen so far, or `""` if none yet. */
  finalOutput(): string;
  /**
   * Why the last assistant message failed, when it ended in `error` or
   * `aborted`; undefined when it ended normally or none has ended yet. A
   * later assistant message (a retry that succeeded) supersedes an earlier
   * failure, so only the final reply decides.
   */
  finalError(): string | undefined;
}

/** Tool-call arguments are summarized, not transcribed; longer JSON is elided. */
const MAX_TOOL_ARGS_LENGTH = 160;

/**
 * Splits a JSONL stream into parsed events. Blank and malformed lines are
 * skipped, so schema drift degrades the trace instead of breaking the spawn.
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

export function createTranscriber(): Transcriber {
  const reader = createJsonlReader();
  let lastAssistantText = "";
  let lastAssistantError: string | undefined;

  function renderEvent(event: unknown): string[] {
    if (typeof event !== "object" || event === null) return [];
    const { type, message } = event as { type?: unknown; message?: unknown };
    if (type === "message_end") return renderMessage(message);
    // Streams that mark tool results with their own event carry the same
    // tool-result message payload as `message_end` does.
    if (type === "tool_result_end") return renderToolResult(message);
    return [];
  }

  function renderMessage(message: unknown): string[] {
    if (typeof message !== "object" || message === null) return [];
    const { role } = message as { role?: unknown };
    if (role === "assistant") return renderAssistantMessage(message);
    if (role === "toolResult") return renderToolResult(message);
    return [];
  }

  function renderAssistantMessage(message: unknown): string[] {
    const { content, stopReason, errorMessage } = message as {
      content?: unknown;
      stopReason?: unknown;
      errorMessage?: unknown;
    };
    // Pi's JSON mode exits 0 even when the final reply is a provider error,
    // so the reply's own stop reason is the only record of the failure.
    lastAssistantError =
      stopReason === "error" || stopReason === "aborted"
        ? typeof errorMessage === "string" && errorMessage !== ""
          ? errorMessage
          : `Request ${stopReason}`
        : undefined;
    if (!Array.isArray(content)) return [];
    const lines: string[] = [];
    const textParts: string[] = [];
    for (const block of content) {
      if (typeof block !== "object" || block === null) continue;
      const {
        type,
        text,
        name,
        arguments: args,
      } = block as {
        type?: unknown;
        text?: unknown;
        name?: unknown;
        arguments?: unknown;
      };
      if (type === "text" && typeof text === "string") {
        // Verbatim: assistant text may contain embedded newlines, is not reflowed,
        // and is kept even when blank so `finalOutput()` never reports a stale
        // earlier answer for a message that really did end empty.
        lines.push(text);
        textParts.push(text);
      } else if (type === "toolCall" && typeof name === "string") {
        lines.push(summarizeToolCall(name, args));
      }
    }
    // A tool-call-only turn leaves the tracked answer text alone.
    if (textParts.length > 0) {
      lastAssistantText = textParts.join("\n");
    }
    return lines;
  }

  function summarizeToolCall(name: string, args: unknown): string {
    let rendered = "";
    if (args !== undefined) {
      try {
        rendered = JSON.stringify(args) ?? "";
      } catch {
        rendered = "[unserializable args]";
      }
    }
    if (rendered.length > MAX_TOOL_ARGS_LENGTH) {
      rendered = `${rendered.slice(0, MAX_TOOL_ARGS_LENGTH)}…`;
    }
    return rendered === "" ? `[tool] ${name}` : `[tool] ${name} ${rendered}`;
  }

  function renderToolResult(message: unknown): string[] {
    if (typeof message !== "object" || message === null) return [];
    const { toolName, isError } = message as {
      toolName?: unknown;
      isError?: unknown;
    };
    const name = typeof toolName === "string" ? toolName : "tool";
    return [
      isError === true ? `[tool done] ${name} (error)` : `[tool done] ${name}`,
    ];
  }

  return {
    feed(chunk: string): string[] {
      return reader.feed(chunk).flatMap(renderEvent);
    },

    event: renderEvent,

    flush(): string[] {
      return reader.flush().flatMap(renderEvent);
    },

    finalOutput(): string {
      return lastAssistantText;
    },

    finalError(): string | undefined {
      return lastAssistantError;
    },
  };
}
