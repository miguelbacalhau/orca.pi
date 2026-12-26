import { Buffer } from "node:buffer";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionRecord } from "../../../src/core/subagents/events.ts";
import {
  createRecording as allocateRecording,
  clipUtf8,
  followRecording,
  listRecordings,
  RECORD_CAP,
  type RecordingWriter,
  readRecording,
  readRecordings,
  recordingFile,
  recordingsSignature,
  replayRecording,
} from "../../../src/core/subagents/recording.ts";

/** Suffixes the mocked randomBytes hands out, in order, before going random. */
const seededSuffixes = vi.hoisted(() => [] as string[]);

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomBytes: (size: number) => {
      const seeded = seededSuffixes.shift();
      return seeded === undefined
        ? actual.randomBytes(size)
        : Buffer.from(seeded, "hex");
    },
  };
});

/**
 * What the next `writeSync` calls do, in order: write at most that many
 * bytes, or fail. Once empty, writes are whole again.
 */
const writes = vi.hoisted(() => ({ plan: [] as (number | Error)[] }));

/** How many bytes each `readSync` asked for, while a test collects them. */
const reads = vi.hoisted(() => ({ sizes: undefined as number[] | undefined }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readSync: ((...args: [number, Buffer, number, number, number]) => {
      reads.sizes?.push(args[3]);
      return actual.readSync(...args);
    }) as typeof actual.readSync,
    writeSync: ((fd: number, bytes: Buffer, offset: number, length: number) => {
      const next = writes.plan.shift();
      if (next === undefined)
        return actual.writeSync(fd, bytes, offset, length);
      if (next instanceof Error) throw next;
      // A short write: only so many bytes go down, as on a nearly full disk.
      return actual.writeSync(fd, bytes, offset, Math.min(length, next));
    }) as typeof actual.writeSync,
  };
});

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-recording-"));
  tempDirs.push(dir);
  return dir;
}

/** Every writer a test allocated, so none leaves its descriptor open. */
const writers: RecordingWriter[] = [];

const createRecording: typeof allocateRecording = (...args) => {
  const writer = allocateRecording(...args);
  writers.push(writer);
  return writer;
};

afterEach(() => {
  writes.plan.length = 0;
  // Ending is a no-op for one already ended, and closes the rest.
  for (const writer of writers.splice(0)) {
    try {
      writer.end({ status: "aborted", exitCode: null });
    } catch {}
  }
  seededSuffixes.length = 0;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const start = {
  harness: "pi",
  model: "anthropic/claude-x",
  agent: "My Agent",
  description: "Does a thing",
  cwd: "/some/project",
};

function records(file: string): SessionRecord[] {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  expect(lines.pop()).toBe("");
  return lines.map((line) => JSON.parse(line) as SessionRecord);
}

/** The byte length of each line of `file`, its LF included. */
function lineBytes(file: string): number[] {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.pop();
  return lines.map((line) => Buffer.byteLength(line, "utf8") + 1);
}

describe("createRecording", () => {
  it("creates the file with its session.start before it returns, readable by owner only", () => {
    const dir = path.join(makeTempDir(), "nested", "agents");
    const now = new Date("2026-08-30T14:05:09.000Z");
    const recording = createRecording(dir, start, () => now);

    expect(recording.id).toMatch(/^20260830-140509-my-agent-[0-9a-f]{6}$/);
    expect(recording.file).toBe(path.join(dir, `${recording.id}.jsonl`));
    expect(fs.statSync(recording.file).mode & 0o777).toBe(0o600);
    expect(records(recording.file)).toEqual([
      {
        seq: 0,
        at: "2026-08-30T14:05:09.000Z",
        type: "session.start",
        id: recording.id,
        ...start,
      },
    ]);
  });

  it("lists a recording read between its allocation and its first event as running", () => {
    const dir = makeTempDir();
    const recording = createRecording(dir, {
      ...start,
      workflow: { runId: "run-1", phase: "review" },
    });
    expect(listRecordings(dir)).toEqual([
      {
        id: recording.id,
        file: recording.file,
        name: "My Agent",
        description: "Does a thing",
        harness: "pi",
        model: "anthropic/claude-x",
        cwd: "/some/project",
        status: "running",
        startedAt: expect.any(String),
        workflow: { runId: "run-1", phase: "review" },
      },
    ]);
  });

  it("numbers its lines, appends each whole, and writes nothing after the end", () => {
    const recording = createRecording(makeTempDir(), start);
    recording.write({
      type: "session.input",
      prompt: "go",
      cwd: "/some/project",
    });
    recording.write({ type: "notice", level: "stderr", lines: ["hm"] });
    recording.end({
      status: "completed",
      exitCode: 0,
      tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
    });
    recording.write({ type: "notice", level: "stderr", lines: ["late"] });
    recording.end({ status: "failed", exitCode: 1 });

    const all = records(recording.file);
    expect(all.map((record) => [record.seq, record.type])).toEqual([
      [0, "session.start"],
      [1, "session.input"],
      [2, "notice"],
      // The tokens, which no reply reported.
      [3, "message"],
      [4, "session.end"],
    ]);
    expect(readRecording(recording.file)).toMatchObject({
      status: "completed",
      exitCode: 0,
      endedAt: all[4]?.at,
      usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
    });
  });

  it("draws another id when one is taken, and gives up after a bounded number", () => {
    const dir = makeTempDir();
    const now = () => new Date("2026-08-30T14:05:09.000Z");
    seededSuffixes.push("aaaaaa");
    const first = createRecording(dir, start, now);
    seededSuffixes.push("aaaaaa", "bbbbbb");
    const second = createRecording(dir, start, now);
    expect(first.id.endsWith("aaaaaa")).toBe(true);
    expect(second.id.endsWith("bbbbbb")).toBe(true);
    // The loser of the race left the winner's file alone.
    expect(records(first.file)).toHaveLength(1);

    seededSuffixes.push(...Array.from({ length: 8 }, () => "aaaaaa"));
    expect(() => createRecording(dir, start, now)).toThrow(
      /could not allocate a free recording id/,
    );
  });

  it("falls back to a generic name", () => {
    const recording = createRecording(makeTempDir(), {
      ...start,
      agent: "!!!",
    });
    expect(recording.id).toMatch(/^\d{8}-\d{6}-agent-[0-9a-f]{6}$/);
  });

  it("makes the log root private, tightening one that was left wider", () => {
    const root = path.join(makeTempDir(), "orca", "logs");
    const recording = createRecording(root, start);
    expect(fs.statSync(root).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.dirname(root)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(recording.file).mode & 0o777).toBe(0o600);
    expect(recordingFile(root, recording.id)).toBe(recording.file);
    // An id is one file name under the root, whatever it is made to say.
    expect(recordingFile(root, "../../etc/passwd")).toBe(
      path.join(root, "passwd.jsonl"),
    );

    fs.chmodSync(root, 0o755);
    createRecording(root, start);
    expect(fs.statSync(root).mode & 0o777).toBe(0o700);
  });
});

describe("short and failed writes", () => {
  it("writes every record whole however short each write falls", () => {
    const dir = makeTempDir();
    // The header in three pieces, then an event and the end byte by byte.
    writes.plan.push(1, 7);
    const recording = createRecording(dir, start);
    expect(records(recording.file)).toHaveLength(1);
    expect(readRecording(recording.file)?.status).toBe("running");

    writes.plan.push(...Array.from({ length: 40 }, () => 1));
    recording.write({ type: "notice", level: "stderr", lines: ["olá — ✓ 🎉"] });
    writes.plan.push(...Array.from({ length: 40 }, () => 1));
    recording.end({ status: "completed", exitCode: 0 });
    writes.plan.length = 0;

    expect(records(recording.file)).toMatchObject([
      { seq: 0, type: "session.start" },
      { seq: 1, type: "notice", lines: ["olá — ✓ 🎉"] },
      { seq: 2, type: "session.end", status: "completed" },
    ]);
    expect(readRecording(recording.file)?.status).toBe("completed");
  });

  it("leaves no file behind an allocation whose header could not be written", () => {
    const dir = makeTempDir();
    // Half the header goes down, then the disk is full.
    writes.plan.push(10, new Error("ENOSPC: no space left on device"));
    expect(() => allocateRecording(dir, start)).toThrow(/ENOSPC/);
    expect(fs.readdirSync(dir)).toEqual([]);
    // A write that reports no progress is a failure, never a loop.
    writes.plan.push(5, 0);
    expect(() => allocateRecording(dir, start)).toThrow(/no progress/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("reports a write that stopped short, in an event and at settlement", () => {
    const dir = makeTempDir();
    const recording = createRecording(dir, start);
    writes.plan.push(12, new Error("ENOSPC: no space left on device"));
    expect(() =>
      recording.write({ type: "notice", level: "stderr", lines: ["lost"] }),
    ).toThrow(/ENOSPC/);
    // Nothing is left of it, and the session still lists running.
    expect(records(recording.file)).toHaveLength(1);
    expect(readRecording(recording.file)?.status).toBe("running");

    writes.plan.push(12, 0);
    expect(() => recording.end({ status: "completed", exitCode: 0 })).toThrow(
      /no progress/,
    );
    expect(readRecording(recording.file)?.status).toBe("running");
    // The descriptor was closed all the same: a later end writes nothing.
    recording.end({ status: "failed", exitCode: 1 });
    expect(readRecording(recording.file)?.status).toBe("running");
  });

  it("stores the four counts of whatever reports tokens, and nothing beside them", () => {
    const recording = createRecording(makeTempDir(), start);
    const priced = {
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
      totalTokens: 10,
      cost: { total: 0.5 },
    };
    recording.write({
      type: "message",
      role: "assistant",
      content: [],
      tokens: priced,
    });
    recording.write({
      type: "notice",
      level: "info",
      lines: [],
      tokens: { ...priced, input: 0.5 },
    });
    recording.end({ status: "completed", exitCode: 0, tokens: priced });
    const tokens = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
    const [, message, notice, end] = records(recording.file);
    expect((message as { tokens?: unknown }).tokens).toEqual(tokens);
    expect(notice).not.toHaveProperty("tokens");
    expect((end as { tokens?: unknown }).tokens).toEqual(tokens);
    expect(fs.readFileSync(recording.file, "utf8")).not.toMatch(
      /cost|totalTokens/,
    );
  });
});

describe("counting a child's tokens", () => {
  const usage = (input: number, output: number) => ({
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
  });
  const reply = (tokens: ReturnType<typeof usage>, model?: string) => ({
    type: "message" as const,
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "hi" }],
    ...(model === undefined ? {} : { model }),
    tokens,
  });
  /** What a tool that reads Pi's session files finds in the lines of `file`. */
  const seen = (file: string) =>
    (records(file) as unknown as Record<string, unknown>[])
      .filter((record) => record.type === "message" && "message" in record)
      .map(({ at, timestamp, message }) => {
        expect(timestamp).toBe(at);
        return message;
      });

  it("gives each reply its tokens, and what no reply reported one line before the end", async () => {
    const recording = createRecording(makeTempDir(), {
      ...start,
      model: "openai-codex/gpt",
    });
    recording.write({ type: "message", role: "user", content: [] });
    recording.write(reply(usage(10, 1)));
    recording.write(reply(usage(20, 2), "openrouter/anthropic/claude"));
    recording.write({
      type: "notice",
      level: "info",
      lines: [],
      tokens: usage(5, 0),
    });
    recording.end({
      status: "completed",
      exitCode: 0,
      // Less input than counted is nothing to take back.
      tokens: usage(25, 40),
    });
    expect(seen(recording.file)).toEqual([
      { role: "assistant", model: "gpt", usage: usage(10, 1) },
      { role: "assistant", model: "anthropic/claude", usage: usage(20, 2) },
      { role: "assistant", model: "anthropic/claude", usage: usage(0, 37) },
    ]);
    expect(records(recording.file).at(-1)?.type).toBe("session.end");
    // The line is for others: a replay draws the two replies alone.
    const replayed = await replayRecording(recording.file);
    expect(replayed?.summary.usage).toEqual(usage(25, 40));
    expect(replayed?.transcript.usage).toEqual(usage(25, 40));
    expect(replayed?.transcript.entries).toHaveLength(3);
  });

  it("names a model that has a price: the one that came up, and never a failure's", () => {
    const recording = createRecording(makeTempDir(), start);
    recording.write({ type: "session.init", model: "claude-opus" });
    recording.write(reply(usage(10, 1)));
    // An API failure, as Claude Code words it.
    recording.write(reply(usage(0, 0), "<synthetic>"));
    recording.end({ status: "failed", exitCode: 1, tokens: usage(10, 5) });
    expect(seen(recording.file)).toEqual([
      { role: "assistant", model: "claude-opus", usage: usage(10, 1) },
      { role: "assistant", model: "claude-opus", usage: usage(0, 4) },
    ]);
  });

  it("adds no line when the replies are the whole of it, or nothing was reported", () => {
    const whole = createRecording(makeTempDir(), start);
    whole.write(reply(usage(10, 1)));
    whole.end({ status: "completed", exitCode: 0, tokens: usage(10, 1) });
    expect(seen(whole.file)).toHaveLength(1);
    const silent = createRecording(makeTempDir(), start);
    silent.end({ status: "failed", exitCode: 1 });
    expect(seen(silent.file)).toEqual([]);
  });

  it("counts nothing of an interactive session, which Pi's own file has", () => {
    const main = createRecording(makeTempDir(), {
      ...start,
      session: { id: "pi-1", reason: "startup" },
    });
    main.write(reply(usage(10, 1)));
    main.end({ status: "completed", exitCode: null, tokens: usage(30, 3) });
    expect(seen(main.file)).toEqual([]);
  });

  it("still ends the recording when that last line cannot be written", () => {
    const recording = createRecording(makeTempDir(), start);
    // Half of it goes down first: the end must not be glued to that.
    writes.plan.push(12, new Error("no space"));
    expect(() =>
      recording.end({ status: "completed", exitCode: 0, tokens: usage(1, 1) }),
    ).toThrow("no space");
    expect(records(recording.file).map((record) => record.type)).toEqual([
      "session.start",
      "session.end",
    ]);
    expect(readRecording(recording.file)?.status).toBe("completed");
  });
});

describe("bounded listing", () => {
  it("clips a large multibyte error to the line a listing reads, whole in the notice before it", () => {
    const dir = makeTempDir();
    const recording = createRecording(dir, start);
    // Multibyte, and full of what JSON escapes to several bytes.
    const error = 'falhou — ✓ 🎉 "quoted"\n\tação\u0001 '.repeat(4000);
    expect(Buffer.byteLength(error, "utf8")).toBeGreaterThan(100_000);
    recording.write({ type: "notice", level: "error", lines: [error] });
    recording.end({ status: "failed", exitCode: 1, error });

    const sizes = lineBytes(recording.file);
    expect(sizes[0]).toBeLessThanOrEqual(RECORD_CAP);
    expect(sizes.at(-1)).toBeLessThanOrEqual(RECORD_CAP);
    const all = records(recording.file);
    expect(all[1]).toMatchObject({ type: "notice", lines: [error] });

    const [listed] = listRecordings(dir);
    expect(listed).toMatchObject({ status: "failed", exitCode: 1 });
    const clipped = listed?.error ?? "";
    expect(clipped.length).toBeGreaterThan(0);
    expect(clipped.endsWith("…")).toBe(true);
    // Cut between characters: no replacement character, and a true prefix.
    expect(clipped).not.toContain("�");
    expect(error.startsWith(clipped.slice(0, -1))).toBe(true);
  });

  it("cuts by bytes without splitting a character", () => {
    expect(clipUtf8("abc", 3)).toBe("abc");
    expect(clipUtf8("a🎉b", 3)).toBe("a…");
    expect(clipUtf8("a🎉b", 5)).toBe("a🎉…");
    expect(clipUtf8("✓✓", 4)).toBe("✓…");
    expect(clipUtf8("ação", 0)).toBe("…");
  });

  it("bounds a session.start whose fields are oversized", () => {
    const dir = makeTempDir();
    const recording = createRecording(dir, {
      ...start,
      agent: "n".repeat(300),
      description: "é".repeat(20_000),
    });
    expect(lineBytes(recording.file)[0]).toBeLessThanOrEqual(RECORD_CAP);
    expect(path.basename(recording.file).length).toBeLessThan(100);
    const [listed] = listRecordings(dir);
    expect(listed).toMatchObject({ id: recording.id, status: "running" });
    expect(listed?.description.startsWith("ééé")).toBe(true);
  });

  it("ignores a torn last line: the session is not over", async () => {
    const dir = makeTempDir();
    const recording = createRecording(dir, start);
    recording.write({ type: "session.input", prompt: "go", cwd: "/p" });
    recording.write({
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "so far" }],
    });
    // The writer died mid-line, even mid-character.
    const torn = Buffer.from(
      '{"seq":3,"at":"2026-08-30T14:05:10.000Z","type":"session.end","status":"completed","error":"✓',
      "utf8",
    );
    fs.appendFileSync(recording.file, torn.subarray(0, torn.length - 1));

    expect(readRecording(recording.file)).toMatchObject({
      id: recording.id,
      status: "running",
    });
    expect(readRecording(recording.file)?.endedAt).toBeUndefined();
    const replayed = await replayRecording(recording.file);
    expect(replayed?.summary.status).toBe("running");
    expect(replayed?.transcript.entries.map((entry) => entry.kind)).toEqual([
      "user",
      "assistant",
    ]);

    // Torn far past what a listing reads, and still only the ends are read.
    fs.appendFileSync(recording.file, "x".repeat(3 * RECORD_CAP));
    expect(readRecording(recording.file)?.status).toBe("running");
  });

  it("lists a session that ended as replay reads it, whatever was torn onto its end", async () => {
    const dir = makeTempDir();
    const recording = createRecording(dir, start);
    recording.write({ type: "session.input", prompt: "go", cwd: "/p" });
    const tokens = { input: 4, output: 3, cacheRead: 2, cacheWrite: 1 };
    recording.end({ status: "completed", exitCode: 0, tokens });
    const whole = readRecording(recording.file);
    expect(whole).toMatchObject({ status: "completed", usage: tokens });

    // A fragment after the last record, mid-character, with no LF.
    const torn = Buffer.from('{"seq":3,"type":"notice","lines":["✓', "utf8");
    fs.appendFileSync(recording.file, torn.subarray(0, torn.length - 1));
    const listed = readRecording(recording.file);
    expect(listed).toEqual(whole);
    const replayed = await replayRecording(recording.file);
    expect(replayed?.summary).toEqual(listed);
    expect(replayed?.transcript.usage).toEqual(tokens);
  });

  it("takes whole counts only for a session's tokens", () => {
    const dir = makeTempDir();
    const recording = createRecording(dir, start);
    recording.end({ status: "completed", exitCode: 0 });
    const text = fs.readFileSync(recording.file, "utf8");
    // A hand-made total no report could store: its schema wants integers.
    fs.writeFileSync(
      recording.file,
      text.replace(
        '"type":"session.end"',
        '"type":"session.end","tokens":{"input":1.5,"output":1,"cacheRead":0,"cacheWrite":0}',
      ),
    );
    expect(readRecording(recording.file)).toMatchObject({
      status: "completed",
    });
    expect(readRecording(recording.file)?.usage).toBeUndefined();
  });

  it("reads a session as running while its last complete line is not session.end, however long", () => {
    const dir = makeTempDir();
    const recording = createRecording(dir, start);
    recording.write({
      type: "tool.result",
      callId: "c1",
      name: "bash",
      content: [{ type: "text", text: "o".repeat(3 * RECORD_CAP) }],
      isError: false,
    });
    expect(readRecording(recording.file)?.status).toBe("running");
    recording.end({ status: "aborted", exitCode: null, abortReason: "owner" });
    expect(readRecording(recording.file)).toMatchObject({
      status: "aborted",
      abortReason: "owner",
      exitCode: null,
    });
    expect(readRecording(recording.file)?.usage).toBeUndefined();
  });

  it("reads only the first and last record of a long recording", () => {
    const dir = makeTempDir();
    const recording = createRecording(dir, start);
    for (let i = 0; i < 200; i++)
      recording.write({
        type: "tool.result",
        callId: `c${i}`,
        name: "read",
        content: [{ type: "text", text: "r".repeat(8192) }],
        isError: false,
      });
    recording.end({ status: "completed", exitCode: 0 });
    const size = fs.statSync(recording.file).size;
    expect(size).toBeGreaterThan(1024 * 1024);

    reads.sizes = [];
    try {
      expect(readRecording(recording.file)?.status).toBe("completed");
      // The head, and a tail window two records deep.
      expect(reads.sizes).toEqual([RECORD_CAP, 2 * RECORD_CAP + 1]);
      // Unchanged since: not read at all.
      reads.sizes = [];
      expect(readRecording(recording.file)?.status).toBe("completed");
      expect(reads.sizes).toEqual([]);
    } finally {
      reads.sizes = undefined;
    }
  });

  it("lists newest first and skips what is not a recording", () => {
    const dir = makeTempDir();
    const older = createRecording(
      dir,
      start,
      () => new Date("2026-08-30T14:05:09.000Z"),
    );
    const newer = createRecording(
      dir,
      start,
      () => new Date("2026-08-30T15:00:00.000Z"),
    );
    fs.writeFileSync(path.join(dir, "garbage.jsonl"), "{not json\n");
    fs.writeFileSync(path.join(dir, "empty.jsonl"), "");
    fs.writeFileSync(path.join(dir, "headless.jsonl"), '{"type":"notice"}\n');
    fs.writeFileSync(path.join(dir, "old.json"), '{"id":"old","usage":{}}');
    fs.writeFileSync(path.join(dir, "old.txt"), "an old trace\n");

    expect(listRecordings(dir).map((agent) => agent.id)).toEqual([
      newer.id,
      older.id,
    ]);
    expect(listRecordings(path.join(dir, "missing"))).toEqual([]);
    expect(readRecording(path.join(dir, "missing.jsonl"))).toBeUndefined();
  });
});

describe("activity", () => {
  const now = () => new Date("2026-08-30T14:05:09.000Z");
  const at = "2026-08-30T14:05:09.000Z";
  const call = (name: string, args: Record<string, unknown>) => ({
    type: "message" as const,
    role: "assistant" as const,
    content: [{ type: "toolCall" as const, id: "c1", name, arguments: args }],
    stopReason: "toolUse" as const,
  });
  const result = (text = "") => ({
    type: "tool.result" as const,
    callId: "c1",
    name: "bash",
    content: [{ type: "text" as const, text }],
    isError: false,
  });
  const activity = (recording: RecordingWriter) =>
    readRecording(recording.file)?.activity;

  it("is the last complete record that says what the agent did, until it ended", () => {
    const recording = createRecording(makeTempDir(), start, now);
    recording.write({ type: "session.input", prompt: "go", cwd: "/p" });
    expect(activity(recording)).toBeUndefined();

    recording.write(call("read", { path: "/some/project/src/foo.ts" }));
    expect(activity(recording)).toEqual({ text: "Read src/foo.ts", at });
    recording.write(result());
    expect(activity(recording)).toEqual({ text: "Bash finished", at });
    // Neither is anything the agent did.
    recording.write({ type: "notice", level: "stderr", lines: ["hm"] });
    recording.write({ type: "session.input", prompt: "on", cwd: "/p" });
    expect(activity(recording)).toEqual({ text: "Bash finished", at });

    recording.end({ status: "completed", exitCode: 0 });
    expect(readRecording(recording.file)).not.toHaveProperty("activity");
  });

  it("keeps it over the line that counts what no reply reported, read before the end", () => {
    const recording = createRecording(
      makeTempDir(),
      { ...start, parent: "main-1" },
      now,
    );
    recording.write(call("bash", { command: "ls" }));
    recording.end({
      status: "completed",
      exitCode: 0,
      tokens: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0 },
    });
    const lines = fs.readFileSync(recording.file, "utf8").trimEnd().split("\n");
    expect(JSON.parse(lines.at(-2) ?? "")).toMatchObject({ role: "usage" });
    // As a reader finds the file between that line and the end's.
    fs.writeFileSync(recording.file, `${lines.slice(0, -1).join("\n")}\n`);
    expect(activity(recording)?.text).toBe("Bash ls");
  });

  it("leaves out a line still being written, and one longer than the tail", () => {
    const recording = createRecording(makeTempDir(), start, now);
    recording.write(call("bash", { command: "ls" }));
    const whole = fs.readFileSync(recording.file);
    fs.appendFileSync(recording.file, '{"seq":2,"type":"tool.result","na');
    expect(activity(recording)?.text).toBe("Bash ls");
    fs.appendFileSync(recording.file, "x".repeat(3 * RECORD_CAP));
    expect(activity(recording)).toBeUndefined();

    // The call is no longer the last thing it did, and what is does not show.
    fs.writeFileSync(recording.file, whole);
    recording.write(result("o".repeat(3 * RECORD_CAP)));
    expect(activity(recording)).toBeUndefined();
    recording.write({ type: "notice", level: "stderr", lines: ["hm"] });
    expect(activity(recording)).toBeUndefined();
    recording.write(call("bash", { command: "pwd" }));
    expect(activity(recording)?.text).toBe("Bash pwd");
  });

  it.each([
    "not json",
    "[1]",
    "{}",
    `{"at":"${at}","type":"message","role":"system","content":[]}`,
    `{"at":"${at}","type":"message","role":"assistant","content":"nope"}`,
    `{"at":"${at}","type":"message","role":"assistant","content":[{"type":"text","text":"a"},{"type":"toolCall"}]}`,
    `{"at":"${at}","type":"message","role":"assistant","partial":true,"content":[{"type":"text","text":"a"}]}`,
    `{"at":"${at}","type":"tool.result","callId":"c1","isError":false}`,
    `{"at":"${at}","type":"tool.result","callId":"c1","name":"bash"}`,
    '{"type":"tool.result","callId":"c1","name":"bash","isError":false}',
    '{"at":"soon","type":"tool.result","callId":"c1","name":"bash","isError":false}',
  ])("says nothing rather than what came before: %s", (line) => {
    const recording = createRecording(makeTempDir(), start, now);
    recording.write(call("bash", { command: "ls" }));
    fs.appendFileSync(recording.file, `${line}\n`);
    expect(readRecording(recording.file)).toMatchObject({ status: "running" });
    expect(activity(recording)).toBeUndefined();
  });

  it("takes no read of its own, and none while the recording stands", () => {
    const recording = createRecording(makeTempDir(), start, now);
    for (let i = 0; i < 200; i++) recording.write(result("r".repeat(200)));
    reads.sizes = [];
    try {
      expect(activity(recording)?.text).toBe("Bash finished");
      expect(reads.sizes).toEqual([RECORD_CAP, 2 * RECORD_CAP + 1]);
      reads.sizes = [];
      expect(activity(recording)?.text).toBe("Bash finished");
      expect(reads.sizes).toEqual([]);
      recording.write(call("bash", { command: "ls" }));
      expect(activity(recording)?.text).toBe("Bash ls");
      expect(reads.sizes).toEqual([RECORD_CAP, 2 * RECORD_CAP + 1]);
    } finally {
      reads.sizes = undefined;
    }
  });
});

describe("refresh", () => {
  it("reads a recording again only when its size or mtime moved", () => {
    const dir = makeTempDir();
    const recording = createRecording(dir, start);
    fs.utimesSync(recording.file, 1_000, 1_000);
    const before = readRecording(recording.file);

    // Same size, same mtime: the cached ends stand, whatever the bytes say.
    const text = fs.readFileSync(recording.file, "utf8");
    fs.writeFileSync(recording.file, text.replace("My Agent", "Ur Agent"));
    fs.utimesSync(recording.file, 1_000, 1_000);
    expect(readRecording(recording.file)).toBe(before);

    recording.end({ status: "completed", exitCode: 0 });
    expect(readRecording(recording.file)).toMatchObject({
      name: "Ur Agent",
      status: "completed",
    });
  });

  it("signs the referenced recordings: each unended one's size and mtime", () => {
    const dir = makeTempDir();
    expect(recordingsSignature(dir, [])).toEqual([]);
    const recording = createRecording(dir, start);
    const unreferenced = createRecording(dir, start);
    const ids = [recording.id, recording.id, "never-recorded"];
    const fresh = JSON.stringify(recordingsSignature(dir, ids));
    expect(fresh).toContain(recording.id);
    // A repeated reference is signed once, and a missing recording by name.
    expect(recordingsSignature(dir, ids)).toHaveLength(2);

    recording.write({ type: "notice", level: "stderr", lines: ["grew"] });
    const grown = JSON.stringify(recordingsSignature(dir, ids));
    expect(grown).not.toBe(fresh);

    // What no journal refers to is not watched.
    unreferenced.write({ type: "notice", level: "stderr", lines: ["grew"] });
    expect(JSON.stringify(recordingsSignature(dir, ids))).toBe(grown);

    recording.end({ status: "completed", exitCode: 0 });
    const ended = JSON.stringify(recordingsSignature(dir, ids));
    expect(ended).not.toBe(grown);
    // Ended: named and no more, so nothing about it can move again.
    expect(JSON.parse(ended)).toEqual([recording.id, ["never-recorded"]]);
  });

  it("resolves references under the log root, each once, and nothing they do not name", () => {
    const dir = makeTempDir();
    const older = createRecording(
      dir,
      start,
      () => new Date("2026-08-30T14:00:00.000Z"),
    );
    const newer = createRecording(
      dir,
      { ...start, parent: "main-1", objective: "obj", phase: "P1" },
      () => new Date("2026-08-30T15:00:00.000Z"),
    );
    createRecording(dir, start);
    // The files of the format before this one, which nothing lists or opens.
    fs.writeFileSync(path.join(dir, "old.json"), '{"id":"old","usage":{}}');
    fs.writeFileSync(path.join(dir, "old.txt"), "an old trace\n");

    const read = readRecordings(dir, [
      older.id,
      newer.id,
      older.id,
      "old",
      "missing",
    ]);
    expect(read.map((agent) => agent.id)).toEqual([newer.id, older.id]);
    expect(read[0]).toMatchObject({
      parent: "main-1",
      objective: "obj",
      phase: "P1",
    });
    expect(read[1]?.main).toBeUndefined();
  });
});

describe("replayRecording", () => {
  it("replays a settled session through the reducer, ended with its recorded totals", async () => {
    const recording = createRecording(makeTempDir(), start);
    recording.write({ type: "session.input", prompt: "go", cwd: "/p" });
    recording.write({
      type: "message",
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hm" },
        {
          type: "toolCall",
          id: "c1",
          name: "bash",
          arguments: { command: "ls" },
        },
        {
          type: "toolCall",
          id: "c2",
          name: "bash",
          arguments: { command: "x" },
        },
      ],
      stopReason: "toolUse",
      tokens: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
    });
    recording.write({
      type: "tool.result",
      callId: "c1",
      name: "bash",
      content: [{ type: "text", text: "a.ts\n" }],
      isError: false,
    });
    recording.write({ type: "notice", level: "error", lines: ["exit 143"] });
    recording.end({
      status: "failed",
      exitCode: 143,
      error: "exit 143",
      tokens: { input: 50, output: 6, cacheRead: 1, cacheWrite: 2 },
    });

    const replayed = await replayRecording(recording.file);
    expect(replayed?.summary).toEqual(readRecording(recording.file));
    expect(replayed?.cwd).toBe("/some/project");
    const entries = replayed?.transcript.entries ?? [];
    expect(entries.map((entry) => entry.kind)).toEqual([
      "user",
      "assistant",
      "tool",
      "tool",
      "notice",
    ]);
    expect(entries[2]).toMatchObject({
      callId: "c1",
      argsComplete: true,
      partial: false,
      result: { content: [{ type: "text", text: "a.ts\n" }], isError: false },
    });
    // The call that never got its result ends interrupted, as it did live.
    expect(entries[3]).toMatchObject({
      callId: "c2",
      interrupted: "agent exited",
    });
    // The error is the recorded notice, said once.
    expect(entries[4]).toMatchObject({ level: "error", text: "exit 143" });
    expect(replayed?.transcript.usage).toEqual({
      input: 50,
      output: 6,
      cacheRead: 1,
      cacheWrite: 2,
    });
  });

  it("survives lines that are not records, and files that are not recordings", async () => {
    const dir = makeTempDir();
    const recording = createRecording(dir, start);
    fs.appendFileSync(
      recording.file,
      [
        "not json",
        '{"type":"message","role":"assistant","content":"nope"}',
        '{"type":"message","role":"system","content":[]}',
        '{"type":"tool.result","content":[]}',
        '{"type":"notice","level":"loud","lines":["x"]}',
        '{"type":"notice","level":"stderr","lines":[1,"kept"]}',
        '{"type":"session.input"}',
        "[1,2,3]",
        "",
      ].join("\n"),
    );
    const replayed = await replayRecording(recording.file);
    expect(replayed?.transcript.entries).toMatchObject([
      { kind: "assistant", message: { content: [] } },
      { kind: "notice", text: "kept" },
    ]);

    fs.writeFileSync(path.join(dir, "other.jsonl"), '{"type":"log"}\n');
    expect(
      await replayRecording(path.join(dir, "other.jsonl")),
    ).toBeUndefined();
    expect(
      await replayRecording(path.join(dir, "missing.jsonl")),
    ).toBeUndefined();
  });
});

describe("followRecording", () => {
  const reply = (text: string) => ({
    type: "message" as const,
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
  });
  const texts = (entries: readonly unknown[]) =>
    JSON.stringify(entries).match(/"text":"[^"]*"/g);

  it("applies what is written after it began, once, and ends with the session", () => {
    const writer = createRecording(makeTempDir(), {
      agent: "scout",
      description: "",
      harness: "pi",
      cwd: "/r",
    });
    writer.write(reply("one"));
    const followed = followRecording(writer.file, writer.id);
    expect(texts(followed.transcript.entries)).toEqual(['"text":"one"']);
    expect(followed.read()).toBe(false);

    // Half a line, cut inside a character, waits for the rest of it.
    const line = Buffer.from(`${JSON.stringify(reply("zwei ü"))}\n`);
    const cut = line.indexOf(Buffer.from("ü")) + 1;
    fs.appendFileSync(writer.file, line.subarray(0, cut));
    expect(followed.read()).toBe(false);
    fs.appendFileSync(writer.file, line.subarray(cut));
    expect(followed.read()).toBe(true);
    expect(texts(followed.transcript.entries)).toEqual([
      '"text":"one"',
      '"text":"zwei ü"',
    ]);

    writer.end({ status: "completed", exitCode: 0 });
    expect(followed.read()).toBe(true);
    expect(followed.read()).toBe(false);
  });

  it("says nothing of a file that is not there", () => {
    const followed = followRecording(path.join(makeTempDir(), "x.jsonl"), "x");
    expect(followed.read()).toBe(false);
    expect(followed.transcript.entries).toEqual([]);
  });
});
