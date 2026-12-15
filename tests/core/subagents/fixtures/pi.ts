/**
 * Feeds recorded `pi --mode json` events to the transcript reducer the way
 * the runner does: through the pi adapter's normalizer, with the prompt
 * applied as the turn's `session.input`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  HarnessEvent,
  SessionInput,
} from "../../../../src/core/subagents/events.ts";
import { createJsonlReader } from "../../../../src/core/subagents/harness/jsonl.ts";
import { createPiNormalizer } from "../../../../src/core/subagents/harness/pi-events.ts";
import {
  createTranscript,
  type TranscriptReducer,
} from "../../../../src/core/subagents/transcript.ts";

/** Recorded by `record.ts` from real `pi --mode json` runs. */
export function fixture(name: string): Record<string, unknown>[] {
  const text = fs.readFileSync(
    path.join(import.meta.dirname, `${name}.jsonl`),
    "utf8",
  );
  const reader = createJsonlReader();
  return [...reader.feed(text), ...reader.flush()] as Record<string, unknown>[];
}

/** The prompt a pi user message carries, however pi shaped its content. */
function promptOf(event: unknown): string | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const { type, message } = event as {
    type?: unknown;
    message?: { role?: unknown; content?: unknown };
  };
  if (type !== "message_start" || message?.role !== "user") return undefined;
  const { content } = message;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block: { type?: unknown; text?: unknown }) =>
      block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
}

export interface PiReducer extends Omit<TranscriptReducer, "apply"> {
  /** Applies one raw pi event; false when it changed nothing. */
  apply(event: unknown): boolean;
  /** Every normalized event applied so far, in order. */
  readonly applied: (HarnessEvent | SessionInput)[];
}

export function piReducer(id = "agent-1"): PiReducer {
  const reducer = createTranscript({ id });
  const normalizer = createPiNormalizer();
  const applied: (HarnessEvent | SessionInput)[] = [];
  return {
    transcript: reducer.transcript,
    applied,
    notice: reducer.notice,
    finalize: reducer.finalize,
    unfinished: reducer.unfinished,
    apply(event) {
      const prompt = promptOf(event);
      const events: (HarnessEvent | SessionInput)[] =
        prompt === undefined
          ? normalizer.event(event)
          : [{ type: "session.input", prompt, cwd: "/work" }];
      let changed = false;
      for (const normalized of events) {
        applied.push(normalized);
        changed = reducer.apply(normalized) || changed;
      }
      return changed;
    },
  };
}
