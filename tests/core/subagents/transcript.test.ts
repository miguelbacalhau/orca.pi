import { describe, expect, it } from "vitest";
import {
  ARGS_CAP,
  capArgs,
  capDetails,
  capResult,
  NOTICE_LINES,
  TEXT_CAP,
  TRANSCRIPT_BUDGET,
  type TranscriptEntry,
} from "../../../src/core/subagents/transcript.ts";
import { fixture, piReducer } from "./fixtures/pi.ts";

function reduce(events: unknown[]) {
  const reducer = piReducer();
  for (const event of events) reducer.apply(event);
  return reducer;
}

function kinds(entries: readonly TranscriptEntry[]): string[] {
  return entries.map((entry) =>
    entry.kind === "tool" ? `tool:${entry.name}` : entry.kind,
  );
}

function tool(entries: readonly TranscriptEntry[], name: string) {
  const entry = entries.find((e) => e.kind === "tool" && e.name === name);
  if (entry?.kind !== "tool") throw new Error(`no ${name} entry`);
  return entry;
}

function assistants(entries: readonly TranscriptEntry[]) {
  return entries.flatMap((e) => (e.kind === "assistant" ? [e] : []));
}

/** The index of the first event matching `predicate`. */
function indexOf(
  events: Record<string, unknown>[],
  predicate: (event: Record<string, unknown>) => boolean,
): number {
  const index = events.findIndex(predicate);
  if (index < 0) throw new Error("no such event");
  return index;
}

const update = (type: string) => (event: Record<string, unknown>) =>
  event.type === "message_update" &&
  (event.assistantMessageEvent as { type: string }).type === type;

describe("transcript reduction of a recorded run", () => {
  const events = fixture("tools");

  it("reduces the run to ordered, settled entries with full content, results, and the prompt's size", () => {
    const { transcript } = reduce(events);
    expect(kinds(transcript.entries)).toEqual([
      "user",
      "assistant",
      "tool:read",
      "tool:bash",
      "assistant",
      "tool:edit",
      "assistant",
    ]);
    expect(transcript.entries[0]).toMatchObject({
      kind: "user",
      text: "Please edit notes.txt",
      bytes: 21,
      lines: 1,
    });

    const replies = assistants(transcript.entries);
    expect(replies.every((e) => !e.streaming)).toBe(true);
    expect(replies[0]?.message.content.map((block) => block.type)).toEqual([
      "thinking",
      "text",
      "toolCall",
      "toolCall",
    ]);
    expect(replies[2]?.message.content).toEqual([
      { type: "text", text: "Done: **edited** the file.\n\n- one\n- two" },
    ]);

    expect(tool(transcript.entries, "read")).toMatchObject({
      args: { path: "notes.txt" },
      argsComplete: true,
      started: true,
      partial: false,
      result: {
        content: [{ type: "text", text: "hello world\n" }],
        isError: false,
      },
    });
    expect(tool(transcript.entries, "bash").result?.content).toEqual([
      { type: "text", text: "one\ntwo\n" },
    ]);
    expect(tool(transcript.entries, "edit").result?.details).toEqual({
      diff: "-1 hello world\n+1 hello — ✓ world",
      firstChangedLine: 1,
    });
  });

  it("streams text and thinking deltas into the open message", () => {
    const reducer = piReducer();
    const firstText = indexOf(events, update("text_delta"));
    for (const event of events.slice(0, firstText + 1)) reducer.apply(event);
    const [open] = assistants(reducer.transcript.entries);
    expect(open?.streaming).toBe(true);
    expect(open?.message.content[0]).toEqual({
      type: "thinking",
      thinking: "Let me look at the file first.",
    });
    const text = open?.message.content[1];
    expect(text?.type).toBe("text");
    expect(
      text?.type === "text" &&
        "I'll read the file, then run a command.".startsWith(text.text),
    ).toBe(true);
    expect(text?.type === "text" && text.text.length).toBeGreaterThan(0);
  });

  it("re-derives streaming tool-call arguments on every delta", () => {
    const reducer = piReducer();
    const editStart = indexOf(
      events,
      (e) =>
        update("toolcall_start")(e) &&
        (e.assistantMessageEvent as { toolName: string }).toolName === "edit",
    );
    for (const event of events.slice(0, editStart + 2)) reducer.apply(event);
    const edit = tool(reducer.transcript.entries, "edit");
    expect(edit.argsComplete).toBe(false);
    expect(edit.started).toBe(false);
    expect(typeof (edit.args as { path?: unknown }).path).toBe("string");

    const end = indexOf(
      events,
      (e) =>
        e.type === "message_end" &&
        JSON.stringify(e.message).includes("call_edit"),
    );
    for (const event of events.slice(editStart + 2, end + 1))
      reducer.apply(event);
    expect(tool(reducer.transcript.entries, "edit")).toMatchObject({
      argsComplete: true,
      args: {
        path: "notes.txt",
        edits: [{ oldText: "hello", newText: "hello — ✓" }],
      },
    });
  });

  it("marks a tool started, then partial, then settled", () => {
    const reducer = piReducer();
    const start = indexOf(
      events,
      (e) => e.type === "tool_execution_start" && e.toolName === "bash",
    );
    const partial = indexOf(
      events,
      (e) =>
        e.type === "tool_execution_update" &&
        JSON.stringify(e.partialResult).includes("one"),
    );
    for (const event of events.slice(0, start + 1)) reducer.apply(event);
    expect(tool(reducer.transcript.entries, "bash")).toMatchObject({
      started: true,
      partial: false,
    });
    expect(tool(reducer.transcript.entries, "bash").result).toBeUndefined();
    for (const event of events.slice(start + 1, partial + 1))
      reducer.apply(event);
    expect(tool(reducer.transcript.entries, "bash")).toMatchObject({
      partial: true,
      result: { content: [{ type: "text", text: "one\ntwo\n" }] },
    });
    for (const event of events.slice(partial + 1)) reducer.apply(event);
    expect(tool(reducer.transcript.entries, "bash").partial).toBe(false);
  });

  it("sums tokens over settled messages, counting the streaming one live", () => {
    const expected = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const event of events) {
      const message = event.message as {
        role?: string;
        usage?: typeof expected;
      };
      if (event.type !== "message_end" || message.role !== "assistant")
        continue;
      expected.input += message.usage?.input ?? 0;
      expected.output += message.usage?.output ?? 0;
      expected.cacheRead += message.usage?.cacheRead ?? 0;
      expected.cacheWrite += message.usage?.cacheWrite ?? 0;
    }
    const whole = reduce(events).transcript;
    expect(whole.usage).toEqual(expected);
    expect(whole.usageReported).toBe(true);

    const reducer = piReducer();
    const firstText = indexOf(events, update("text_delta"));
    for (const event of events.slice(0, firstText + 1)) reducer.apply(event);
    expect(reducer.transcript.usage.input).toBeGreaterThan(0);
  });

  it("counts tokens only, whatever a message says it cost, and says when none were reported", () => {
    const message = (usage: unknown) => ({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        usage,
      },
    });
    const reducer = piReducer();
    expect(reducer.transcript.usageReported).toBe(false);
    // No usage, and usage that is not four counts, report nothing.
    reducer.apply(message(undefined));
    reducer.apply(message({ input: 1, output: 1 }));
    expect(reducer.transcript.usageReported).toBe(false);
    reducer.apply(
      message({
        input: 10,
        output: 5,
        cacheRead: 2,
        cacheWrite: 1,
        cost: { input: 0.1, total: 0.25 },
      }),
    );
    expect(reducer.transcript.usageReported).toBe(true);
    expect(reducer.transcript.usage).toEqual({
      input: 10,
      output: 5,
      cacheRead: 2,
      cacheWrite: 1,
    });
    expect(JSON.stringify(reducer.transcript)).not.toContain("cost");
  });

  it("replaces the counted tokens with the final totals it is ended with", () => {
    const reducer = reduce(events);
    const totals = { input: 9, output: 8, cacheRead: 7, cacheWrite: 6 };
    reducer.finalize({ status: "completed", tokens: totals });
    expect(reducer.transcript.usage).toEqual(totals);
  });

  it("moves each changed entry's rev and the transcript's with it", () => {
    const reducer = piReducer();
    const firstText = indexOf(events, update("text_delta"));
    for (const event of events.slice(0, firstText)) reducer.apply(event);
    const [open] = assistants(reducer.transcript.entries);
    const before = open?.rev ?? 0;
    const user = reducer.transcript.entries[0];
    const userRev = user?.rev;
    reducer.apply(events[firstText]);
    expect(open?.rev).toBeGreaterThan(before);
    expect(reducer.transcript.rev).toBe(open?.rev);
    expect(user?.rev).toBe(userRev);
  });
});

describe("transcript reduction of failures and retries", () => {
  it("takes a non-streamed message whole from its start", () => {
    const final = fixture("tools")
      .filter(
        (e) =>
          e.type === "message_end" &&
          (e.message as { role: string }).role === "assistant",
      )
      .at(-1);
    const reducer = piReducer();
    reducer.apply({ type: "message_start", message: final?.message });
    const [open] = assistants(reducer.transcript.entries);
    expect(open?.streaming).toBe(true);
    expect(open?.message.content).toEqual(
      (final?.message as { content: unknown } | undefined)?.content,
    );
    reducer.apply(final);
    expect(assistants(reducer.transcript.entries)).toHaveLength(1);
    expect(assistants(reducer.transcript.entries)[0]?.streaming).toBe(false);
  });

  it("keeps an aborted reply's partial text and stop reason", () => {
    const { transcript } = reduce(fixture("aborted"));
    const [reply] = assistants(transcript.entries);
    expect(reply).toMatchObject({
      streaming: false,
      message: {
        stopReason: "aborted",
        content: [{ type: "text", text: "Halfway through" }],
      },
    });
  });

  it("adds nothing for an agent_end that will retry", () => {
    const { transcript } = reduce(fixture("retry"));
    expect(kinds(transcript.entries)).toEqual([
      "user",
      "assistant",
      "assistant",
    ]);
    const [failed, recovered] = assistants(transcript.entries);
    expect(failed?.message.stopReason).toBe("error");
    expect(failed?.message.error).toEqual(expect.any(String));
    expect(recovered?.message.content).toEqual([
      { type: "text", text: "Recovered after a retry." },
    ]);
  });

  it("gives a call its reply's error when the reply failed mid-call", () => {
    const reducer = piReducer();
    const message = {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "c1",
          name: "bash",
          arguments: { command: "x" },
        },
      ],
      stopReason: "error",
      errorMessage: "stream reset",
    };
    reducer.apply({ type: "message_start", message });
    reducer.apply({ type: "message_end", message });
    expect(tool(reducer.transcript.entries, "bash")).toMatchObject({
      argsComplete: false,
      result: {
        content: [{ type: "text", text: "stream reset" }],
        isError: true,
      },
    });
  });

  it("finalizes a run killed mid-tool: partial kept, tool interrupted, error noted", () => {
    const reducer = reduce(fixture("killed"));
    const bash = tool(reducer.transcript.entries, "bash");
    expect(bash.partial).toBe(true);
    reducer.finalize({ status: "failed", errorMessage: "exit 143" });
    expect(bash).toMatchObject({
      interrupted: "agent exited",
      result: { content: [{ type: "text", text: "started\n" }] },
    });
    expect(reducer.transcript.entries.at(-1)).toMatchObject({
      kind: "notice",
      level: "error",
      text: "exit 143",
    });
  });

  it("finalizes a run killed mid-text and mid-arguments", () => {
    const events = fixture("tools");
    const midArgs = indexOf(events, update("toolcall_delta"));
    const reducer = piReducer();
    for (const event of events.slice(0, midArgs + 1)) reducer.apply(event);
    reducer.finalize({ status: "aborted" });
    const [open] = assistants(reducer.transcript.entries);
    expect(open?.streaming).toBe(false);
    expect(open?.message.content[1]).toEqual({
      type: "text",
      text: "I'll read the file, then run a command.",
    });
    expect(tool(reducer.transcript.entries, "read")).toMatchObject({
      argsComplete: false,
      interrupted: "agent exited",
    });
    // An owner's kill has no error to report.
    expect(reducer.transcript.entries.at(-1)?.kind).toBe("tool");
    // Nothing applies after the end.
    expect(reducer.apply(events[midArgs + 1])).toBe(false);
  });

  it("puts a notice that arrives mid-reply before the reply, where a recording has it", () => {
    const events = fixture("tools");
    const firstText = indexOf(events, update("text_delta"));
    const reducer = piReducer();
    for (const event of events.slice(0, firstText + 1)) reducer.apply(event);
    reducer.notice("stderr", ["warming up"]);
    reducer.notice("stderr", ["still warming"]);
    expect(kinds(reducer.transcript.entries)).toEqual([
      "user",
      "notice",
      "assistant",
    ]);
    expect(reducer.transcript.entries[1]).toMatchObject({
      text: "warming up\nstill warming",
    });
  });

  it("notes a context compaction from its start, with its trigger and sizes", () => {
    const reducer = piReducer();
    // Said at once: a child that dies compacting still shows it began.
    reducer.apply({ type: "compaction_start", reason: "threshold" });
    expect(reducer.applied).toEqual([
      {
        type: "notice",
        level: "info",
        lines: ["context compaction started (threshold)"],
        compaction: { trigger: "threshold" },
      },
    ]);
    reducer.applied.length = 0;
    reducer.apply({
      type: "compaction_end",
      reason: "threshold",
      result: { tokensBefore: 150000, estimatedTokensAfter: 32000 },
      aborted: false,
    });
    expect(reducer.applied).toEqual([
      {
        type: "notice",
        level: "info",
        lines: ["context compacted (threshold): 150000 → 32000 tokens"],
        compaction: {
          trigger: "threshold",
          tokensBefore: 150000,
          tokensAfter: 32000,
        },
      },
    ]);
    expect(reducer.transcript.entries).toMatchObject([
      { kind: "notice", level: "info" },
      { kind: "notice", level: "info" },
    ]);
  });
});

describe("transcript events it ignores", () => {
  it("changes nothing for lifecycle, retry, compaction, and unknown events", () => {
    const reducer = piReducer();
    const ignored = [
      { type: "session", version: 3, id: "s", cwd: "/work" },
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "turn_end", message: {}, toolResults: [] },
      { type: "agent_settled" },
      { type: "agent_end", messages: [], willRetry: false },
      { type: "auto_retry_start", attempt: 1, maxAttempts: 3 },
      { type: "auto_retry_end", success: true, attempt: 1 },
      { type: "queue_update", steering: [], followUp: [] },
      { type: "something_new" },
      {
        type: "message_start",
        message: { role: "toolResult", toolCallId: "c", content: [] },
      },
      {
        type: "message_end",
        message: { role: "toolResult", toolCallId: "c", content: [] },
      },
      { type: "message_end", message: { role: "user", content: "hi" } },
      // A `start` update, and one with no open message.
      {
        type: "message_update",
        assistantMessageEvent: { type: "start" },
      },
      null,
      "not an event",
      42,
    ];
    for (const event of ignored) expect(reducer.apply(event)).toBe(false);
    expect(reducer.transcript.entries).toEqual([]);
    expect(reducer.transcript.rev).toBe(0);
  });
});

describe("transcript retention budget", () => {
  it("caps each result text block, keeping bash's tail and others' head, and drops images", () => {
    const big = `${"a".repeat(TEXT_CAP)}${"z".repeat(100)}`;
    const read = capResult(
      "read",
      {
        content: [
          { type: "image", data: "AAAA", mimeType: "image/jpeg" },
          { type: "text", text: big },
        ],
      },
      false,
    );
    const bash = capResult(
      "bash",
      { content: [{ type: "text", text: big }] },
      false,
    );
    expect(read.content).toHaveLength(1);
    expect(read.content[0]?.text.startsWith("aaa")).toBe(true);
    expect(read.content[0]?.text).toMatch(/truncated, 32 KB total/);
    expect(bash.content[0]?.text.endsWith("zzz")).toBe(true);
    expect(read.content[0]?.text.length).toBeLessThan(TEXT_CAP + 100);
  });

  it("whitelists details per built-in tool", () => {
    expect(
      capDetails("edit", {
        diff: "d".repeat(TEXT_CAP + 10),
        patch: "p",
        firstChangedLine: 4,
      }),
    ).toEqual({
      diff: expect.stringMatching(/truncated/),
      firstChangedLine: 4,
    });
    expect(
      capDetails("bash", {
        truncation: { content: "x".repeat(50_000), truncated: true },
        fullOutputPath: "/tmp/out",
      }),
    ).toEqual({ truncation: { truncated: true }, fullOutputPath: "/tmp/out" });
    expect(
      capDetails("read", {
        truncation: { content: "x", truncatedBy: "lines" },
      }),
    ).toEqual({ truncation: { truncatedBy: "lines" } });
    expect(capDetails("custom", { small: true })).toEqual({ small: true });
    expect(capDetails("custom", { big: "x".repeat(5000) })).toBeUndefined();
  });

  it("caps arguments at 16 KB of JSON, sparing the short fields", () => {
    const small = { path: "a.ts" };
    expect(capArgs(small)).toBe(small);
    const capped = capArgs({
      path: "a.ts",
      edits: [{ oldText: "o".repeat(40_000), newText: "n" }],
    }) as { path: string; edits: { oldText: string }[] };
    expect(capped.path).toBe("a.ts");
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(ARGS_CAP);
    const many = capArgs({
      parts: Array.from({ length: 2000 }, () => "x".repeat(300)),
    });
    expect(many).toEqual({ "[arguments dropped]": expect.any(String) });
  });

  it("keeps the last notice lines across entries", () => {
    const reducer = piReducer();
    reducer.notice(
      "stderr",
      Array.from({ length: 150 }, (_, i) => `a${i}`),
    );
    reducer.notice("error", ["boom"]);
    reducer.notice(
      "stderr",
      Array.from({ length: 100 }, (_, i) => `b${i}`),
    );
    const lines = reducer.transcript.entries.flatMap((entry) =>
      entry.kind === "notice" && entry.text !== ""
        ? entry.text.split("\n")
        : [],
    );
    expect(lines).toHaveLength(NOTICE_LINES);
    expect(lines.at(-1)).toBe("b99");
    expect(lines[0]).toBe("a51");
  });

  it("stubs the oldest settled results past the budget", () => {
    const reducer = piReducer();
    const text = "r".repeat(TEXT_CAP);
    const count = Math.ceil(TRANSCRIPT_BUDGET / TEXT_CAP) + 8;
    for (let i = 0; i < count; i++) {
      reducer.apply({
        type: "tool_execution_start",
        toolCallId: `c${i}`,
        toolName: "read",
        args: { path: `${i}.ts` },
      });
      reducer.apply({
        type: "tool_execution_end",
        toolCallId: `c${i}`,
        toolName: "read",
        // Each block is itself over the cap, so every one is capped first.
        result: { content: [{ type: "text", text: `${text}tail` }] },
        isError: false,
      });
    }
    expect(reducer.transcript.bytes).toBeLessThanOrEqual(TRANSCRIPT_BUDGET);
    const tools = reducer.transcript.entries.flatMap((e) =>
      e.kind === "tool" ? [e] : [],
    );
    expect(tools[0]?.result?.content).toEqual([
      { type: "text", text: "[payload dropped — see agent-1.jsonl]" },
    ]);
    expect(tools.at(-1)?.result?.content[0]?.text).toMatch(/^r+/);
  });

  it("caps a huge prompt but remembers its size", () => {
    const reducer = piReducer();
    const prompt = `${"line\n".repeat(20_000)}end`;
    reducer.apply({
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: prompt }] },
    });
    expect(reducer.transcript.entries[0]).toMatchObject({
      kind: "user",
      bytes: prompt.length,
      lines: 20_001,
    });
    const entry = reducer.transcript.entries[0];
    expect(entry?.kind === "user" && entry.text.length).toBeLessThan(
      prompt.length,
    );
  });
});
