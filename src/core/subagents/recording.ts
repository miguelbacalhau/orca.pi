/**
 * A session's durable record: one append-only JSONL file per session, each
 * line a normalized `SessionRecord` (`events.ts`). The writer here is the
 * only thing that appends to one; a listing reads only its two ends; a
 * replay applies the whole of it to the live transcript reducer.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { stepText } from "./activity.ts";
import {
  type ContentBlock,
  type HarnessEvent,
  type SessionEnd,
  type SessionEvent,
  type SessionInput,
  type SessionStart,
  type StopReason,
  type TextBlock,
  type TokenUsage,
  tokensOf,
  type UsageRecord,
} from "./events.ts";
import { createTranscript, type Transcript } from "./transcript.ts";
import type { SpawnAttribution } from "./types.ts";
import { addUsage, emptyUsage, usageBeyond } from "./usage.ts";

/**
 * The most bytes a `session.start` or `session.end` line takes, its LF
 * included: what a listing reads from either end of a recording.
 */
export const RECORD_CAP = 4096;

/** Where the recording of session `id` is under the log root `root`. */
export function recordingFile(root: string, id: string): string {
  // An id is a file name of the writer's own making; one that is not names nothing.
  return path.join(root, `${path.basename(id)}.jsonl`);
}

/**
 * Makes the log root, private to its owner: a directory this creates is
 * 0700, and so is the root itself even when something made it wider.
 */
function privateDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((fs.statSync(dir).mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

function sanitizeName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    // A file name has its own limit, and the name is only a hint.
    .slice(0, 48);
  return cleaned === "" ? "agent" : cleaned;
}

function timestampSlug(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  );
}

/** How many random suffixes an allocation tries before giving up. */
const ID_ALLOCATION_ATTEMPTS = 8;

/** `text` within `limit` bytes of UTF-8, cut between characters. */
export function clipUtf8(text: string, limit: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return text;
  let end = Math.max(0, limit);
  // Never inside a character: back off its continuation bytes.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return `${bytes.subarray(0, end).toString("utf8")}…`;
}

function clipStrings(value: unknown, limit: number): unknown {
  if (typeof value === "string") return clipUtf8(value, limit);
  if (Array.isArray(value))
    return value.map((item) => clipStrings(item, limit));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        clipStrings(item, limit),
      ]),
    );
  return value;
}

/**
 * One record as its line, LF included. A `bounded` one fits `RECORD_CAP`
 * bytes: its strings are cut shorter until it does, since escaping can
 * make a line several times the length of the text it carries.
 */
function lineOf(record: object, bounded: boolean): string {
  const whole = `${JSON.stringify(record)}\n`;
  if (!bounded || Buffer.byteLength(whole, "utf8") <= RECORD_CAP) return whole;
  for (const limit of [1024, 256, 64, 16, 0]) {
    const line = `${JSON.stringify(clipStrings(record, limit))}\n`;
    if (Buffer.byteLength(line, "utf8") <= RECORD_CAP) return line;
  }
  throw new Error("a session record does not fit its line");
}

/**
 * `record` as it is stored. Whatever reports `tokens` reports the four
 * counts and nothing else: a harness's usage object satisfies the type with
 * its price still on it, and no price is ever written.
 */
function stored<T extends object>(record: T): T {
  if (!("tokens" in record)) return record;
  const { tokens: reported, ...rest } = record;
  const tokens = tokensOf(reported);
  return (tokens === undefined ? rest : { ...rest, tokens }) as T;
}

/**
 * The fields by which a tool that counts tokens (ccusage) reads a line of a
 * recording as a reply in one of Pi's session files, beside which the log
 * root is. They name no cost: such a tool then works out its own. The
 * model is without its provider, as Pi's files have it: `gpt`, not
 * `openai-codex/gpt`.
 */
function countable(at: string, model: string | undefined, usage: TokenUsage) {
  return {
    timestamp: at,
    message: {
      role: "assistant",
      ...(model === undefined
        ? {}
        : { model: model.slice(model.indexOf("/") + 1) }),
      usage,
    },
  };
}

function isNothing(usage: TokenUsage): boolean {
  return Object.values(usage).every((count) => count === 0);
}

/**
 * Writes the whole of `line`, however many writes that takes: a short write
 * under disk pressure must not leave half a record that reads as success.
 * What a failed one left is taken back, or the next line would be part of it.
 */
function writeLine(fd: number, line: string): void {
  const bytes = Buffer.from(line, "utf8");
  let offset = 0;
  try {
    while (offset < bytes.length) {
      const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error("recording write made no progress");
      offset += written;
    }
  } catch (error) {
    try {
      if (offset > 0) fs.ftruncateSync(fd, fs.fstatSync(fd).size - offset);
    } catch {}
    throw error;
  }
}

/** What a writer appends between a recording's first and last record. */
export type RecordedEvent = Exclude<
  SessionEvent,
  SessionStart | UsageRecord | SessionEnd
>;

/**
 * The one writer of a recording. It holds the file open from allocation to
 * `end`, and never reopens it by path. Every write is one whole line, and
 * a failed one throws to the caller.
 */
export interface RecordingWriter {
  readonly id: string;
  readonly file: string;
  /** Appends one record. Nothing is written once the recording ended. */
  write(event: RecordedEvent): void;
  /** Appends `session.end` and closes the file, even when the write fails. */
  end(end: Omit<SessionEnd, "type">): void;
}

/**
 * Allocates a recording in the log root `dir` (made 0700 when missing):
 * draws its id, creates `<id>.jsonl` (0600) and writes `session.start`, all
 * before returning. The exclusive create makes
 * the claim one filesystem operation, so two spawns of the same name in the
 * same second cannot share a file, and a file that exists always has its
 * header: a failed header write removes the file again.
 *
 * A child's replies are countable, each by its own tokens. What its total has
 * beyond them (a harness's side calls, a compaction, output that a reply did
 * not report in full) is one more line before `session.end`, which replays as
 * nothing. An interactive session's are not: Pi's own file has them already.
 */
export function createRecording(
  dir: string,
  start: Omit<SessionStart, "type" | "id">,
  now: () => Date = () => new Date(),
): RecordingWriter {
  privateDirectory(dir);
  const prefix = `${timestampSlug(now())}-${sanitizeName(start.agent)}`;
  let seq = 0;
  const stamp = <T extends object>(event: T) => ({
    seq: seq++,
    at: now().toISOString(),
    ...event,
  });
  const child = start.session === undefined;
  // The last one that ran, for what no reply reports.
  let { model } = start;
  let counted = emptyUsage();

  /** Writes `event`, countable when it is a child's reply. */
  function append(fd: number, event: RecordedEvent): void {
    const record = stamp(stored(event));
    const reply =
      child && record.type === "message" && record.role === "assistant"
        ? record
        : undefined;
    const named = record.type === "session.init" ? record.model : reply?.model;
    // Claude Code words an API failure as a reply of the model `<synthetic>`.
    if (named !== undefined && !named.startsWith("<")) model = named;
    const tokens = reply?.tokens;
    if (tokens === undefined || isNothing(tokens)) {
      writeLine(fd, lineOf(record, false));
      return;
    }
    writeLine(
      fd,
      lineOf({ ...record, ...countable(record.at, model, tokens) }, false),
    );
    counted = addUsage(counted, tokens);
  }

  /** Writes what a child's `total` has that none of its replies counted. */
  function appendRest(fd: number, total: TokenUsage | undefined): void {
    if (!child || total === undefined) return;
    const rest = usageBeyond(total, counted);
    if (isNothing(rest)) return;
    const record = stamp<UsageRecord>({ type: "message", role: "usage" });
    writeLine(
      fd,
      lineOf({ ...record, ...countable(record.at, model, rest) }, true),
    );
  }

  for (let attempt = 0; attempt < ID_ALLOCATION_ATTEMPTS; attempt++) {
    const id = `${prefix}-${randomBytes(3).toString("hex")}`;
    const file = path.join(dir, `${id}.jsonl`);
    let fd: number;
    try {
      fd = fs.openSync(file, "ax", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      writeLine(
        fd,
        lineOf(stamp({ type: "session.start", id, ...start }), true),
      );
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {}
      fs.rmSync(file, { force: true });
      throw error;
    }
    let open = true;
    return {
      id,
      file,
      write(event) {
        if (!open) return;
        append(fd, event);
      },
      end(end) {
        if (!open) return;
        open = false;
        try {
          appendRest(fd, tokensOf(end.tokens));
        } finally {
          try {
            writeLine(
              fd,
              lineOf(stamp(stored({ type: "session.end", ...end })), true),
            );
          } finally {
            fs.closeSync(fd);
          }
        }
      },
    };
  }

  throw new Error(
    `could not allocate a free recording id for "${start.agent}" in ${dir} after ${ID_ALLOCATION_ATTEMPTS} attempts`,
  );
}

/** What a running agent last did, as far as its recording says. */
export interface RecordedActivity {
  /** One short line, safe to draw. */
  text: string;
  /** ISO-8601, when it was recorded. */
  at: string;
}

/** A recording as a listing shows it, by its first record and its last ones. */
export interface RecordingSummary {
  id: string;
  /** The recording itself. */
  file: string;
  /** The agent definition's name. */
  name: string;
  description: string;
  harness: string;
  model: string | null;
  cwd: string;
  /** The recording of the session that spawned it. */
  parent?: string;
  /** An interactive session's own recording, which is nobody's child. */
  main?: true;
  /** The objective, attempt and phase the session worked for, when it had one. */
  objective?: string;
  attempt?: string;
  phase?: string;
  /**
   * `running` until `session.end` is written: whether it really still runs
   * is its owner's to say, and without a living owner it is unreported.
   */
  status: "running" | "completed" | "failed" | "aborted";
  /** Set on `aborted`: the run's owner killed it. */
  abortReason?: "owner";
  /**
   * Absent once it ended, and whenever the end of the recording that a
   * listing reads does not say.
   */
  activity?: RecordedActivity;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  /** Clipped; the whole error is in the recording. */
  error?: string;
  /** Final token totals. Absent means unreported. */
  usage?: TokenUsage;
  /** The turns a multi-turn session took, once it ended; absent on a one-shot run. */
  turns?: number;
  /** The orchestrating run and phase, when the spawn happened inside a spawn scope. */
  workflow?: SpawnAttribution;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parse(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const endStatuses: readonly unknown[] = [
  "completed",
  "failed",
  "aborted",
] satisfies SessionEnd["status"][];

/**
 * The summary two parsed records amount to, or undefined when the first is
 * not a well-formed `session.start`: a recording is a file anyone can edit,
 * and one bad file must not take down whatever lists them.
 */
function summarize(
  file: string,
  start: Record<string, unknown> | undefined,
  last: Record<string, unknown> | undefined,
): RecordingSummary | undefined {
  if (start === undefined || start.type !== "session.start") return undefined;
  const { id, agent, harness, cwd, at, workflow } = start;
  if (typeof id !== "string" || typeof agent !== "string") return undefined;
  if (typeof harness !== "string" || typeof cwd !== "string") return undefined;
  if (typeof at !== "string") return undefined;
  const summary: RecordingSummary = {
    id,
    file,
    name: agent,
    description: typeof start.description === "string" ? start.description : "",
    harness,
    model: typeof start.model === "string" ? start.model : null,
    cwd,
    ...(typeof start.parent === "string" ? { parent: start.parent } : {}),
    ...(isObject(start.session) ? { main: true as const } : {}),
    ...(typeof start.objective === "string"
      ? { objective: start.objective }
      : {}),
    ...(typeof start.attempt === "string" ? { attempt: start.attempt } : {}),
    ...(typeof start.phase === "string" ? { phase: start.phase } : {}),
    status: "running",
    startedAt: at,
    ...(isObject(workflow) &&
    typeof workflow.runId === "string" &&
    typeof workflow.phase === "string"
      ? { workflow: { runId: workflow.runId, phase: workflow.phase } }
      : {}),
  };
  if (last === undefined || last.type !== "session.end") return summary;
  if (!endStatuses.includes(last.status)) return summary;
  const usage = tokensOf(last.tokens);
  return {
    ...summary,
    status: last.status as SessionEnd["status"],
    ...(last.abortReason === "owner" ? { abortReason: "owner" as const } : {}),
    ...(typeof last.at === "string" ? { endedAt: last.at } : {}),
    ...(typeof last.exitCode === "number" || last.exitCode === null
      ? { exitCode: last.exitCode }
      : {}),
    ...(typeof last.error === "string" ? { error: last.error } : {}),
    ...(usage === undefined ? {} : { usage }),
    ...(typeof last.turns === "number" &&
    Number.isInteger(last.turns) &&
    last.turns >= 0
      ? { turns: last.turns }
      : {}),
  };
}

const LF = 0x0a;

/** The most a listing reads from a recording's end. */
const TAIL_WINDOW = 2 * RECORD_CAP + 1;

/**
 * A recording's first record and its last complete lines, read from either
 * end of the file and never from its middle. An incomplete trailing line
 * is ignored, as a replay ignores it, while it leaves the record before it
 * inside the window; so is a line that began before the window, which no
 * `session.end` is long enough to do.
 */
function readEnds(
  fd: number,
  size: number,
): {
  start: Record<string, unknown> | undefined;
  tail: string[];
} {
  const head = Buffer.alloc(Math.min(size, RECORD_CAP));
  const headRead = fs.readSync(fd, head, 0, head.length, 0);
  const headEnd = head.subarray(0, headRead).indexOf(LF);
  if (headEnd < 0) return { start: undefined, tail: [] };
  const start = parse(head.subarray(0, headEnd).toString("utf8"));

  const length = Math.min(size, TAIL_WINDOW);
  const tail = Buffer.alloc(length);
  const tailRead = fs.readSync(fd, tail, 0, length, size - length);
  const window = tail.subarray(0, tailRead);
  // What follows the last LF is still being written, or torn: not a record.
  const end = window.lastIndexOf(LF);
  const first = length < size ? window.indexOf(LF) + 1 : 0;
  if (end < first) return { start, tail: [] };
  return { start, tail: window.toString("utf8", first, end).split("\n") };
}

/**
 * What the agent last did, by the last of the lines `tail` that says so. A
 * line that cannot be made out ends the search: what is before it may be long
 * past.
 */
function lastActivity(
  tail: readonly string[],
  cwd: string,
): RecordedActivity | undefined {
  for (const line of tail.toReversed()) {
    const record = parse(line);
    if (typeof record?.type !== "string") return undefined;
    // Notices, prompts and the like are nothing the agent did.
    if (record.type !== "message" && record.type !== "tool.result") continue;
    // Nor is the line that counts what no reply reported.
    if (record.role === "user" || record.role === "usage") continue;
    const step = replayable(record);
    // A partial one is written as the session is settled.
    if (step === undefined || record.partial === true) return undefined;
    if (step.type === "message") {
      const { content } = record;
      if (!Array.isArray(content) || content.length !== step.content.length)
        return undefined;
    } else if (
      step.type !== "tool.result" ||
      typeof record.name !== "string" ||
      typeof record.isError !== "boolean"
    )
      return undefined;
    const text = stepText(step, cwd);
    if (text === undefined) continue;
    const at = typeof record.at === "string" ? Date.parse(record.at) : NaN;
    return Number.isNaN(at)
      ? undefined
      : { text, at: new Date(at).toISOString() };
  }
  return undefined;
}

interface Cached {
  size: number;
  mtimeMs: number;
  summary: RecordingSummary | undefined;
}

/** Each recording's parsed ends, good for as long as its size and mtime stand. */
const cache = new Map<string, Cached>();

function cached(file: string): Cached | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    cache.delete(file);
    return undefined;
  }
  const known = cache.get(file);
  // Unchanged since the last look: not even opened.
  if (known?.size === stat.size && known.mtimeMs === stat.mtimeMs) return known;
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    cache.delete(file);
    return undefined;
  }
  try {
    // The size the ends are read at, which a writer may have moved since.
    const { size, mtimeMs } = fs.fstatSync(fd);
    const { start, tail } = readEnds(fd, size);
    const summary = summarize(file, start, parse(tail.at(-1) ?? ""));
    if (summary?.status === "running") {
      const activity = lastActivity(tail, summary.cwd);
      if (activity !== undefined) summary.activity = activity;
    }
    const entry = { size, mtimeMs, summary };
    cache.set(file, entry);
    return entry;
  } catch {
    cache.delete(file);
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * One recording's summary, or undefined for a file that is missing,
 * unreadable or not a recording. Only its two ends are read, and only when
 * its size or mtime moved since the last look.
 */
export function readRecording(file: string): RecordingSummary | undefined {
  return cached(file)?.summary;
}

function recordingFiles(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return []; // nothing has ever recorded here
  }
  return names
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => path.join(dir, name));
}

/** Every recording in `dir`, newest first; a file that is not one is skipped. */
export function listRecordings(dir: string): RecordingSummary[] {
  const found = recordingFiles(dir).flatMap((file) => {
    const summary = readRecording(file);
    return summary === undefined ? [] : [summary];
  });
  // ISO-8601 timestamps sort lexicographically.
  found.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return found;
}

/**
 * The recordings `ids` name under the log root `root`, newest first, each
 * once however often its id is repeated. An id without a readable recording
 * there is left out: nothing else is looked for anywhere.
 */
export function readRecordings(
  root: string,
  ids: Iterable<string>,
): RecordingSummary[] {
  const found = [...new Set(ids)].flatMap((id) => {
    const summary = readRecording(recordingFile(root, id));
    return summary === undefined ? [] : [summary];
  });
  found.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return found;
}

/**
 * What a watcher of the recordings `ids` name compares between looks: the
 * size and mtime of each that has not ended. One that ended never changes
 * again, so it is named and no more; so is one that is not there.
 */
export function recordingsSignature(
  root: string,
  ids: Iterable<string>,
): unknown[] {
  return [...new Set(ids)].map((id) => {
    const entry = cached(recordingFile(root, id));
    if (entry === undefined) return [id];
    return entry.summary?.status !== "running"
      ? id
      : [id, entry.size, entry.mtimeMs];
  });
}

/** A recording read whole and applied to the transcript reducer. */
export interface ReplayedSession {
  summary: RecordingSummary;
  /** The worktree the session ran in, where its tools' paths resolve. */
  cwd: string;
  transcript: Transcript;
}

const stopReasons: readonly unknown[] = [
  "stop",
  "length",
  "toolUse",
  "error",
  "aborted",
] satisfies StopReason[];

function textBlocks(value: unknown): TextBlock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((block): TextBlock[] =>
    isObject(block) && block.type === "text" && typeof block.text === "string"
      ? [{ type: "text", text: block.text }]
      : [],
  );
}

function contentBlocks(value: unknown): ContentBlock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((block): ContentBlock[] => {
    if (!isObject(block)) return [];
    if (block.type === "text" && typeof block.text === "string")
      return [{ type: "text", text: block.text }];
    if (block.type === "thinking" && typeof block.thinking === "string")
      return [{ type: "thinking", thinking: block.thinking }];
    if (
      block.type === "toolCall" &&
      typeof block.id === "string" &&
      typeof block.name === "string"
    )
      return [
        {
          type: "toolCall",
          id: block.id,
          name: block.name,
          arguments: isObject(block.arguments) ? block.arguments : {},
        },
      ];
    return [];
  });
}

/**
 * The event a stored record replays as, or undefined for one that replays
 * as nothing. Each is rebuilt field by field: the file may have been edited,
 * and the reducer trusts the shape of what it is given.
 */
function replayable(
  record: Record<string, unknown>,
): HarnessEvent | SessionInput | undefined {
  switch (record.type) {
    case "session.input":
      return typeof record.prompt === "string"
        ? {
            type: "session.input",
            prompt: record.prompt,
            cwd: typeof record.cwd === "string" ? record.cwd : "",
          }
        : undefined;
    case "message": {
      if (record.role !== "assistant" && record.role !== "user")
        return undefined;
      const tokens = tokensOf(record.tokens);
      return {
        type: "message",
        role: record.role,
        ...(record.partial === true ? { partial: true as const } : {}),
        content: contentBlocks(record.content),
        ...(stopReasons.includes(record.stopReason)
          ? { stopReason: record.stopReason as StopReason }
          : {}),
        ...(typeof record.error === "string" ? { error: record.error } : {}),
        ...(typeof record.model === "string" ? { model: record.model } : {}),
        ...(tokens === undefined ? {} : { tokens }),
      };
    }
    case "tool.result":
      return typeof record.callId === "string"
        ? {
            type: "tool.result",
            callId: record.callId,
            name: typeof record.name === "string" ? record.name : "tool",
            content: textBlocks(record.content),
            ...(record.details === undefined
              ? {}
              : { details: record.details }),
            isError: record.isError === true,
            ...(record.partial === true ? { partial: true as const } : {}),
          }
        : undefined;
    case "notice": {
      const { level, lines } = record;
      if (level !== "stderr" && level !== "error" && level !== "info")
        return undefined;
      if (!Array.isArray(lines)) return undefined;
      const tokens = tokensOf(record.tokens);
      return {
        type: "notice",
        level,
        lines: lines.filter((line) => typeof line === "string"),
        ...(tokens === undefined ? {} : { tokens }),
      };
    }
    default:
      return undefined;
  }
}

/**
 * Replays a recording through the live reducer, so a settled session reads
 * exactly as it did while it ran. A recording without `session.end` replays
 * as far as its last complete line and is left open. Undefined for a file
 * that is missing or not a recording.
 */
export async function replayRecording(
  file: string,
): Promise<ReplayedSession | undefined> {
  let text: string;
  try {
    text = await fs.promises.readFile(file, "utf8");
  } catch {
    return undefined;
  }
  const lines = text.split("\n");
  // What follows the last LF is an incomplete line, or nothing.
  lines.pop();
  const records = lines.flatMap((line) => {
    const record = parse(line.endsWith("\r") ? line.slice(0, -1) : line);
    return record === undefined ? [] : [record];
  });
  const start = records[0];
  const last = records.at(-1);
  const summary = summarize(file, start, last);
  if (summary === undefined) return undefined;
  const reducer = createTranscript({ id: summary.id });
  for (const record of records) {
    const event = replayable(record);
    if (event !== undefined) reducer.apply(event);
  }
  if (summary.status !== "running")
    reducer.finalize({
      status: summary.status,
      ...(summary.usage === undefined ? {} : { tokens: summary.usage }),
    });
  return { summary, cwd: summary.cwd, transcript: reducer.transcript };
}

/** A recording read as it grows; see `followRecording`. */
export interface FollowedRecording {
  readonly transcript: Transcript;
  /** Applies what was written since; whether there was anything. */
  read(): boolean;
}

/**
 * Reads the recording of session `id` through the live reducer as another
 * process writes it: all there is now, then what each `read` finds after it.
 * A line still being written waits for its end. A file that cannot be read
 * says nothing new.
 */
export function followRecording(file: string, id: string): FollowedRecording {
  const reducer = createTranscript({ id });
  let offset = 0;
  let ended = false;

  const apply = (line: string): void => {
    const record = parse(line);
    if (record === undefined || ended) return;
    if (record.type === "session.end") {
      ended = true;
      if (!endStatuses.includes(record.status)) return;
      const tokens = tokensOf(record.tokens);
      reducer.finalize({
        status: record.status as SessionEnd["status"],
        ...(tokens === undefined ? {} : { tokens }),
      });
      return;
    }
    const event = replayable(record);
    if (event !== undefined) reducer.apply(event);
  };

  const read = (): boolean => {
    if (ended) return false;
    let fd: number;
    try {
      fd = fs.openSync(file, "r");
    } catch {
      return false;
    }
    let bytes: Buffer;
    try {
      const size = fs.fstatSync(fd).size - offset;
      if (size <= 0) return false;
      bytes = Buffer.alloc(size);
      bytes = bytes.subarray(0, fs.readSync(fd, bytes, 0, size, offset));
    } catch {
      return false;
    } finally {
      fs.closeSync(fd);
    }
    const end = bytes.lastIndexOf(LF) + 1;
    if (end === 0) return false;
    offset += end;
    for (const line of bytes.toString("utf8", 0, end - 1).split("\n"))
      apply(line);
    return true;
  };

  read();
  return { transcript: reducer.transcript, read };
}
