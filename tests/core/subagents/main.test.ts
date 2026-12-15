import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionRecord } from "../../../src/core/subagents/events.ts";
import { openMainRecording } from "../../../src/core/subagents/main.ts";
import {
  readRecording,
  readRecordings,
  replayRecording,
} from "../../../src/core/subagents/recording.ts";
import { sumUsage } from "../../../src/core/subagents/usage.ts";

const dirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "main-recording-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function records(file: string): SessionRecord[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as SessionRecord);
}

const start = {
  cwd: "/repo/main",
  model: "anthropic/claude",
  thinking: "high" as const,
  session: { id: "pi-session-1", file: "/sessions/1.jsonl", reason: "resume" },
};

const usage = {
  input: 10,
  output: 5,
  cacheRead: 2,
  cacheWrite: 1,
  cost: { total: 0.42 },
};

describe("openMainRecording", () => {
  it("writes its header at once, naming the pi session, its file and the start reason", () => {
    const root = path.join(makeTempDir(), "orca", "logs");
    const main = openMainRecording(root, start);
    expect(path.dirname(main.file)).toBe(root);
    expect(fs.statSync(main.file).mode & 0o777).toBe(0o600);
    expect(records(main.file)).toEqual([
      {
        seq: 0,
        at: expect.any(String),
        type: "session.start",
        id: main.id,
        harness: "pi",
        model: "anthropic/claude",
        thinking: "high",
        agent: "session",
        description: "The interactive session",
        cwd: "/repo/main",
        session: {
          id: "pi-session-1",
          file: "/sessions/1.jsonl",
          reason: "resume",
        },
      },
    ]);
    expect(readRecording(main.file)).toMatchObject({
      id: main.id,
      main: true,
      status: "running",
    });
    main.close();
  });

  it("records the messages, tool results and compactions it is shown, and nothing else", async () => {
    const main = openMainRecording(makeTempDir(), start);
    main.event({
      type: "message_end",
      message: { role: "user", content: "fix the bug" },
    });
    main.event({ type: "message_start", message: { role: "assistant" } });
    main.event({ type: "message_update", assistantMessageEvent: {} });
    main.event({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude",
        content: [
          { type: "text", text: "on it" },
          { type: "toolCall", id: "c1", name: "bash", arguments: { c: "ls" } },
        ],
        stopReason: "toolUse",
        usage,
      },
    });
    main.event({
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "a.ts" }] },
      isError: false,
    });
    main.event({
      type: "session_compact",
      reason: "threshold",
      compactionEntry: { tokensBefore: 9000 },
    });
    main.event({
      type: "session_compact_failed",
      reason: "manual",
      aborted: false,
      errorMessage: "no model",
    });
    main.event({ type: "turn_end" });
    main.event(undefined);
    main.close();
    // Closed: nothing more is written, and a second close is nothing.
    main.event({
      type: "message_end",
      message: { role: "user", content: "late" },
    });
    main.close();

    const written = records(main.file);
    expect(written.map((record) => record.type)).toEqual([
      "session.start",
      "message",
      "message",
      "tool.result",
      "notice",
      "notice",
      "session.end",
    ]);
    expect(written.map((record) => record.seq)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(written[1]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "fix the bug" }],
    });
    expect(written[2]).toMatchObject({
      role: "assistant",
      model: "anthropic/claude",
      stopReason: "toolUse",
      tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 },
    });
    expect(written[3]).toMatchObject({ callId: "c1", isError: false });
    expect(written[4]).toMatchObject({
      level: "info",
      compaction: { trigger: "threshold", tokensBefore: 9000 },
    });
    expect(written[5]).toMatchObject({
      level: "error",
      lines: ["context compaction (manual) failed: no model"],
    });
    expect(written[6]).toMatchObject({
      status: "completed",
      tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 },
    });
    // No price reaches the file.
    expect(fs.readFileSync(main.file, "utf8")).not.toMatch(/cost/);

    // It replays like any session.
    const replayed = await replayRecording(main.file);
    expect(replayed?.summary).toMatchObject({
      main: true,
      status: "completed",
    });
    expect(replayed?.transcript.entries.length).toBeGreaterThan(0);
  });

  it("counts what a compaction's summary took, once, and no price of it", () => {
    const main = openMainRecording(makeTempDir(), start);
    main.event({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "stop", usage },
    });
    main.event({
      type: "session_compact",
      reason: "manual",
      compactionEntry: {
        tokensBefore: 9000,
        usage: {
          input: 100,
          output: 20,
          cacheRead: 3,
          cacheWrite: 4,
          totalTokens: 127,
          cost: { input: 1, output: 2, total: 3 },
        },
      },
    });
    // A compaction that reports no usage adds nothing.
    main.event({
      type: "session_compact",
      reason: "threshold",
      compactionEntry: { tokensBefore: 500 },
    });
    main.close();
    const written = records(main.file);
    expect(written[2]).toMatchObject({
      type: "notice",
      compaction: { trigger: "manual", tokensBefore: 9000 },
      tokens: { input: 100, output: 20, cacheRead: 3, cacheWrite: 4 },
    });
    expect(written[3]).not.toHaveProperty("tokens");
    const summed = {
      input: usage.input + 100,
      output: usage.output + 20,
      cacheRead: usage.cacheRead + 3,
      cacheWrite: usage.cacheWrite + 4,
    };
    expect(written[4]).toMatchObject({ type: "session.end", tokens: summed });
    expect(readRecording(main.file)?.usage).toEqual(summed);
    expect(fs.readFileSync(main.file, "utf8")).not.toMatch(/cost|totalTokens/);
  });

  it("is never counted as a child's spend, even when something lists it", () => {
    const root = makeTempDir();
    const main = openMainRecording(root, start);
    main.event({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "stop", usage },
    });
    main.close();
    const listed = readRecordings(root, [main.id]);
    expect(listed).toHaveLength(1);
    expect(sumUsage(listed)).toEqual({
      total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      byAgent: {},
      unreported: 0,
      reported: 0,
    });
  });

  it("ends unreported when no reply reported tokens", () => {
    const main = openMainRecording(makeTempDir(), start);
    main.close();
    expect(readRecording(main.file)?.status).toBe("completed");
    expect(readRecording(main.file)?.usage).toBeUndefined();
  });
});
