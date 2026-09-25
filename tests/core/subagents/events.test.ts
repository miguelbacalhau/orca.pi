import { describe, expect, it } from "vitest";
import { createTranscriber } from "../../../src/core/subagents/events.ts";

/** Serialize events the way the child's `--mode json` stdout does: one JSON object per line. */
const jsonl = (...events: unknown[]) =>
  events.map((event) => `${JSON.stringify(event)}\n`).join("");

const assistantText = (...texts: string[]) => ({
  type: "message_end",
  message: {
    role: "assistant",
    content: texts.map((text) => ({ type: "text", text })),
  },
});

const assistantToolCall = (name: string, args: unknown) => ({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name, arguments: args }],
  },
});

const toolResultMessage = (toolName: string, isError = false) => ({
  role: "toolResult",
  toolCallId: "call-1",
  toolName,
  content: [{ type: "text", text: "result body" }],
  isError,
});

const toolResult = (toolName: string, isError = false) => ({
  type: "message_end",
  message: toolResultMessage(toolName, isError),
});

/** Feed a whole stream in one chunk and drain it, returning every rendered line. */
const transcribeAll = (stream: string): string[] => {
  const transcriber = createTranscriber();
  return [...transcriber.feed(stream), ...transcriber.flush()];
};

describe("createTranscriber", () => {
  it("renders assistant text and tool-call summaries in stream and content order", () => {
    const stream = jsonl(
      assistantText("hello"),
      assistantToolCall("bash", { command: "ls" }),
      toolResult("bash"),
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "thinking about it" },
            {
              type: "toolCall",
              id: "call-1",
              name: "read",
              arguments: { path: "a.ts" },
            },
            { type: "text", text: "and the answer" },
          ],
        },
      },
    );
    const transcriber = createTranscriber();

    expect(transcriber.feed(stream)).toEqual([
      "hello",
      '[tool] bash {"command":"ls"}',
      "[tool done] bash",
      "thinking about it",
      '[tool] read {"path":"a.ts"}',
      "and the answer",
    ]);
    expect(transcriber.finalOutput()).toBe("thinking about it\nand the answer");
  });

  it("produces the same lines when the stream arrives one character at a time", () => {
    const stream = jsonl(
      assistantText("hello"),
      assistantToolCall("read", { path: "a.ts" }),
      assistantText("done"),
    );
    const transcriber = createTranscriber();

    const lines: string[] = [];
    for (const char of stream) {
      lines.push(...transcriber.feed(char));
    }
    lines.push(...transcriber.flush());

    expect(lines).toEqual(transcribeAll(stream));
    expect(transcriber.finalOutput()).toBe("done");
  });

  it("drains a trailing unterminated line only on flush, and flush is idempotent", () => {
    const transcriber = createTranscriber();
    const complete = jsonl(assistantText("hello"));
    const trailing = JSON.stringify(assistantText("last")); // no trailing newline

    expect(transcriber.feed(`${complete}${trailing}`)).toEqual(["hello"]);
    expect(transcriber.finalOutput()).toBe("hello");

    expect(transcriber.flush()).toEqual(["last"]);
    expect(transcriber.finalOutput()).toBe("last");
    expect(transcriber.flush()).toEqual([]);
  });

  it("tracks the last assistant message as the final output, even an empty one, ignoring later tool traffic", () => {
    const transcriber = createTranscriber();
    expect(transcriber.finalOutput()).toBe("");

    transcriber.feed(jsonl(assistantText("first answer")));
    expect(transcriber.finalOutput()).toBe("first answer");

    transcriber.feed(
      jsonl(
        assistantText("the answer"),
        assistantToolCall("bash", { command: "ls" }),
        toolResult("bash"),
      ),
    );
    expect(transcriber.finalOutput()).toBe("the answer");

    transcriber.feed(jsonl(assistantText("  ")));
    expect(transcriber.finalOutput()).toBe("  ");
    transcriber.feed(jsonl(assistantText("")));
    expect(transcriber.finalOutput()).toBe("");
  });

  it("skips malformed, unknown, and non-assistant lines without throwing", () => {
    const transcriber = createTranscriber();
    const noise = [
      "not json at all\n",
      "42\n",
      '"a string"\n',
      "null\n",
      "\n",
      "   \n",
      jsonl({
        type: "unknown_event",
        message: { role: "assistant", content: [] },
      }),
      jsonl({ type: "message_end" }),
      jsonl({ type: "message_end", message: null }),
      jsonl({ type: "message_end", message: { role: "assistant" } }),
      jsonl({
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: "x" }] },
      }),
      jsonl({
        type: "message_update",
        message: { role: "assistant", content: [] },
      }),
    ].join("");

    let lines: string[] = [];
    expect(() => {
      lines = [
        ...transcriber.feed(jsonl(assistantText("before"))),
        ...transcriber.feed(noise),
        ...transcriber.feed(jsonl(assistantText("after"))),
        ...transcriber.flush(),
      ];
    }).not.toThrow();

    expect(lines).toEqual(["before", "after"]);
    expect(transcriber.finalOutput()).toBe("after");
  });

  it("keeps assistant text verbatim, including newlines and blank blocks", () => {
    expect(
      transcribeAll(jsonl(assistantText("line one\nline two", "   ", ""))),
    ).toEqual(["line one\nline two", "   ", ""]);
  });

  it("renders CRLF-terminated lines identically to LF ones", () => {
    const lf = jsonl(
      assistantText("hello"),
      assistantToolCall("bash", { command: "ls" }),
    );
    const crlf = lf.split("\n").join("\r\n");

    expect(transcribeAll(crlf)).toEqual(transcribeAll(lf));
  });

  it("summarizes a tool call without arguments and truncates long ones", () => {
    const longArgs = { command: "x".repeat(400) };

    const [noArgs] = transcribeAll(
      jsonl({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "c", name: "list" }],
        },
      }),
    );
    const [truncated] = transcribeAll(
      jsonl(assistantToolCall("bash", longArgs)),
    );

    expect(noArgs).toBe("[tool] list");
    expect(truncated.startsWith('[tool] bash {"command":"xxx')).toBe(true);
    expect(truncated.endsWith("…")).toBe(true);
    expect(truncated.length).toBe("[tool] bash ".length + 161);
  });

  it("renders tool results from message_end and tool_result_end, marking failures and unnamed tools", () => {
    const stream = jsonl(
      toolResult("bash", true),
      toolResult("bash", false),
      { type: "tool_result_end", message: toolResultMessage("read") },
      { type: "tool_result_end", message: toolResultMessage("read", true) },
      { type: "message_end", message: { role: "toolResult", isError: false } },
    );

    expect(transcribeAll(stream)).toEqual([
      "[tool done] bash (error)",
      "[tool done] bash",
      "[tool done] read",
      "[tool done] read (error)",
      "[tool done] tool",
    ]);
  });
});
