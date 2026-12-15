/**
 * An interactive session's own recording: the same JSONL as a child's, fed
 * from the events pi hands an extension while the session runs. Only what is
 * observed live is written; nothing is ever read back from pi's session
 * file, so an instance that starts on an old session (a reload, a resume, a
 * fork) records none of its earlier turns again.
 */
import {
  type ContentBlock,
  type MainSession,
  type MessageEvent,
  type NoticeEvent,
  type TokenUsage,
  type ToolResultEvent,
  tokensOf,
} from "./events.ts";
import { createPiNormalizer } from "./harness/pi-events.ts";
import { createRecording, type RecordingWriter } from "./recording.ts";
import type { ThinkingLevel } from "./types.ts";

export interface MainRecordingStart {
  cwd: string;
  /** `provider/id`, when the session has a model. */
  model?: string;
  thinking?: ThinkingLevel;
  session: MainSession;
}

/** The one writer of a main session's recording. */
export interface MainRecording {
  readonly id: string;
  readonly file: string;
  /**
   * Records what one live pi extension event amounts to: a finished message,
   * a tool's result, a compaction. Every other event is nothing. A failed
   * write throws.
   */
  event(event: unknown): void;
  /** Writes `session.end` and closes the file. Later calls do nothing. */
  close(): void;
}

/** What a main recording keeps between its first and last record. */
type Kept = MessageEvent | ToolResultEvent | NoticeEvent;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A user message's text, whichever of pi's two shapes it has. */
function userContent(content: unknown): ContentBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block): ContentBlock[] =>
    isObject(block) && block.type === "text" && typeof block.text === "string"
      ? [{ type: "text", text: block.text }]
      : [],
  );
}

/** The records one extension event is kept as. */
function persisted(
  event: unknown,
  normalize: (event: unknown) => Kept[],
): Kept[] {
  if (!isObject(event)) return [];
  switch (event.type) {
    case "message_end": {
      const message = event.message;
      if (isObject(message) && message.role === "user")
        return [
          {
            type: "message",
            role: "user",
            content: userContent(message.content),
          },
        ];
      return normalize(event);
    }
    case "tool_execution_end":
      return normalize(event);
    case "session_compact": {
      const entry = isObject(event.compactionEntry)
        ? event.compactionEntry
        : {};
      const trigger =
        typeof event.reason === "string" ? event.reason : undefined;
      const before =
        typeof entry.tokensBefore === "number" &&
        Number.isFinite(entry.tokensBefore)
          ? entry.tokensBefore
          : undefined;
      // What summarizing took in tokens, which no reply reports.
      const tokens = tokensOf(entry.usage);
      return [
        {
          type: "notice",
          level: "info",
          lines: [
            `context compacted${trigger === undefined ? "" : ` (${trigger})`}${
              before === undefined ? "" : `: ${before} tokens before`
            }`,
          ],
          compaction: {
            ...(trigger === undefined ? {} : { trigger }),
            ...(before === undefined ? {} : { tokensBefore: before }),
          },
          ...(tokens === undefined ? {} : { tokens }),
        },
      ];
    }
    case "session_compact_failed": {
      const trigger =
        typeof event.reason === "string" ? event.reason : undefined;
      const why = trigger === undefined ? "" : ` (${trigger})`;
      const aborted = event.aborted === true;
      return [
        {
          type: "notice",
          level: aborted ? "info" : "error",
          lines: [
            aborted
              ? `context compaction${why} aborted`
              : `context compaction${why} failed${
                  typeof event.errorMessage === "string"
                    ? `: ${event.errorMessage}`
                    : ""
                }`,
          ],
          compaction: { ...(trigger === undefined ? {} : { trigger }) },
        },
      ];
    }
    default:
      return [];
  }
}

/**
 * Opens the recording of one session instance in the log root `logRoot`:
 * the file exists, with its `session.start`, once this returns. Its
 * `session.end` carries the tokens of the replies recorded here, and of
 * nothing earlier.
 */
export function openMainRecording(
  logRoot: string,
  start: MainRecordingStart,
): MainRecording {
  const writer: RecordingWriter = createRecording(logRoot, {
    harness: "pi",
    ...(start.model === undefined ? {} : { model: start.model }),
    ...(start.thinking === undefined ? {} : { thinking: start.thinking }),
    agent: "session",
    description: "The interactive session",
    cwd: start.cwd,
    session: start.session,
  });
  const normalizer = createPiNormalizer();
  const normalize = (event: unknown): Kept[] =>
    normalizer.event(event).filter(
      (normalized): normalized is Kept =>
        // What the harness resolved is on `session.start` already.
        normalized.type === "message" ||
        normalized.type === "tool.result" ||
        normalized.type === "notice",
    );
  let total: TokenUsage | undefined;
  let closed = false;
  return {
    id: writer.id,
    file: writer.file,
    event(event) {
      if (closed) return;
      for (const record of persisted(event, normalize)) {
        const tokens =
          record.type === "tool.result" ? undefined : record.tokens;
        if (tokens !== undefined)
          total = {
            input: (total?.input ?? 0) + tokens.input,
            output: (total?.output ?? 0) + tokens.output,
            cacheRead: (total?.cacheRead ?? 0) + tokens.cacheRead,
            cacheWrite: (total?.cacheWrite ?? 0) + tokens.cacheWrite,
          };
        writer.write(record);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      writer.end({
        status: "completed",
        exitCode: null,
        ...(total === undefined ? {} : { tokens: total }),
      });
    },
  };
}
