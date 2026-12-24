import { plainText } from "../layout/api.ts";
import { CLAUDE_CALLS, near } from "./claude-calls.ts";
import type { MessageEvent, ToolResultEvent } from "./events.ts";
import type { LiveAgent } from "./live.ts";
import type { TranscriptEntry } from "./transcript.ts";

/** The argument of each of Pi's tools that says what a call is about. */
const SUBJECTS: ReadonlyMap<string, readonly string[]> = new Map([
  ["read", ["file_path", "path"]],
  ["edit", ["file_path", "path"]],
  ["write", ["file_path", "path"]],
  ["ls", ["path"]],
  ["bash", ["command"]],
  ["grep", ["pattern"]],
  ["find", ["pattern"]],
  // Claude Code's own, which no tool of Pi's draws.
  ["WebSearch", ["query"]],
  ["WebFetch", ["url"]],
]);

/** The most characters a line takes. */
export const ACTIVITY_CAP = 100;

function oneLine(text: string): string {
  const characters = [...plainText(text).replace(/\s+/g, " ").trim()];
  return characters.length > ACTIVITY_CAP
    ? `${characters.slice(0, ACTIVITY_CAP - 1).join("")}…`
    : characters.join("");
}

/** A tool's name, the same for Claude's as for the one of Pi's it draws as. */
function toolName(name: string): string {
  const tool = CLAUDE_CALLS.get(name)?.as ?? name;
  return SUBJECTS.has(tool) ? tool.replace(/^./, (c) => c.toUpperCase()) : tool;
}

/** What a call is about; empty for a tool that is not known. */
function subject(name: string, args: Record<string, unknown>, cwd: string) {
  const claude = CLAUDE_CALLS.get(name);
  let given = args;
  if (claude !== undefined) {
    if (claude.needs.some((key) => typeof args[key] !== "string")) return "";
    // Only what was just checked: the rest can be of any shape.
    given = claude.args(
      Object.fromEntries(claude.needs.map((key) => [key, args[key]])),
      cwd,
    );
  }
  for (const key of SUBJECTS.get(claude?.as ?? name) ?? []) {
    const value = given[key];
    if (typeof value !== "string") continue;
    return key.endsWith("path") ? String(near(value, cwd)) : value;
  }
  return "";
}

/** What an agent did: a reply of its own, or a call that gave its result. */
export type Step =
  | Pick<MessageEvent, "type" | "content" | "stopReason">
  | Pick<ToolResultEvent, "type" | "name" | "isError">;

/**
 * `step` as one short line, whichever harness took it and wherever it was
 * read; undefined for a reply with nothing in it. A reply that calls tools is
 * its last call. `cwd` is where the agent works, and `streaming` that the
 * reply is not finished.
 */
export function stepText(
  step: Step,
  cwd: string,
  streaming = false,
): string | undefined {
  if (step.type === "tool.result")
    return oneLine(
      `${toolName(step.name)} ${step.isError ? "failed" : "finished"}`,
    );
  const failed = step.stopReason === "error" || step.stopReason === "aborted";
  const call = step.content.findLast((block) => block.type === "toolCall");
  if (call !== undefined)
    return oneLine(
      `${toolName(call.name)} ${failed ? "failed" : subject(call.name, call.arguments, cwd)}`,
    );
  if (failed) return "reply failed";
  const last = step.content.at(-1);
  if (last === undefined) return undefined;
  if (last.type === "thinking") return "thinking";
  return streaming ? "writing a reply" : "replied";
}

function entryText(entry: TranscriptEntry, cwd: string): string | undefined {
  if (entry.kind === "assistant") {
    const { content, stopReason } = entry.message;
    // Each call has an entry of its own, which knows how far it is.
    if (content.some((block) => block.type === "toolCall")) return undefined;
    return stepText(
      { type: "message", content, ...(stopReason && { stopReason }) },
      cwd,
      entry.streaming,
    );
  }
  if (entry.kind !== "tool") return undefined;
  const { name, callId: id, result } = entry;
  if (result !== undefined && !entry.partial) {
    return stepText(
      { type: "tool.result", name, isError: result.isError },
      cwd,
    );
  }
  // Arguments still streaming could name half a path.
  const args = entry.argsComplete || entry.started ? entry.args : {};
  return stepText(
    {
      type: "message",
      content: [
        {
          type: "toolCall",
          id,
          name,
          arguments: args as Record<string, unknown>,
        },
      ],
    },
    cwd,
  );
}

/**
 * What a running agent of this process does now, by the last entry that says
 * so, in the words that `RecordingSummary.activity` has for one of another
 * process; undefined once it ended, and before it did anything.
 */
export function liveActivity(
  agent: Pick<LiveAgent, "status" | "cwd" | "transcript">,
): string | undefined {
  if (agent.status !== "running") return undefined;
  for (const entry of agent.transcript.entries.toReversed()) {
    const text = entryText(entry, agent.cwd);
    if (text !== undefined) return text;
  }
  return undefined;
}
