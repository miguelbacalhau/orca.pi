import { describe, expect, it } from "vitest";
import { isPersisted } from "../../../../src/core/subagents/events.ts";
import {
  createPiNormalizer,
  withoutMoney,
} from "../../../../src/core/subagents/harness/pi-events.ts";
import { fixture } from "../fixtures/pi.ts";

const priced = {
  input: 10,
  output: 5,
  cacheRead: 2,
  cacheWrite: 1,
  totalTokens: 18,
  cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
};

function normalize(events: unknown[]) {
  const normalizer = createPiNormalizer();
  return events.flatMap((event) => normalizer.event(event));
}

describe("the pi normalizer", () => {
  it("keeps tokens and named fields only: no cost of a priced stream gets through", () => {
    const message = {
      role: "assistant",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-x",
      content: [
        { type: "thinking", thinking: "hm", thinkingSignature: "sig" },
        { type: "text", text: "ok", textSignature: "sig" },
        {
          type: "toolCall",
          id: "c1",
          name: "task",
          arguments: { prompt: "go" },
        },
      ],
      usage: priced,
      stopReason: "toolUse",
      timestamp: 1,
    };
    const out = normalize([
      { type: "session", version: 3, id: "s", cwd: "/work" },
      { type: "message_start", message: { ...message, content: [] } },
      {
        type: "message_update",
        usage: priced,
        assistantMessageEvent: { type: "text_start", contentIndex: 0 },
      },
      {
        type: "message_update",
        usage: priced,
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "o",
        },
      },
      { type: "message_end", message },
      {
        type: "tool_execution_update",
        toolCallId: "c1",
        toolName: "task",
        partialResult: {
          content: [{ type: "text", text: "half" }],
          details: { usage: priced },
        },
      },
      {
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "task",
        result: {
          content: [
            { type: "image", data: "AAAA", mimeType: "image/png" },
            { type: "text", text: "done" },
          ],
          // A nested agent's own bill, as a tool reports it.
          details: {
            total_cost_usd: 1.5,
            runs: [{ costUSD: 0.5, usage: priced, turns: 2 }],
          },
        },
        isError: false,
      },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/cost/i);
    const tokens = { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 };
    expect(out).toEqual([
      { type: "session.init", executable: "pi", model: "anthropic/claude-x" },
      {
        type: "message.start",
        content: [],
        model: "anthropic/claude-x",
        tokens,
      },
      {
        type: "message.delta",
        index: 0,
        block: { type: "text", text: "" },
        tokens,
      },
      {
        type: "message.delta",
        index: 0,
        block: { type: "text", text: "o" },
        tokens,
      },
      {
        type: "message",
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hm" },
          { type: "text", text: "ok" },
          {
            type: "toolCall",
            id: "c1",
            name: "task",
            arguments: { prompt: "go" },
          },
        ],
        stopReason: "toolUse",
        model: "anthropic/claude-x",
        tokens,
      },
      {
        type: "tool.update",
        callId: "c1",
        content: [{ type: "text", text: "half" }],
        details: {
          usage: {
            input: 10,
            output: 5,
            cacheRead: 2,
            cacheWrite: 1,
            totalTokens: 18,
          },
        },
      },
      {
        type: "tool.result",
        callId: "c1",
        name: "task",
        content: [{ type: "text", text: "done" }],
        details: {
          runs: [
            {
              usage: {
                input: 10,
                output: 5,
                cacheRead: 2,
                cacheWrite: 1,
                totalTokens: 18,
              },
              turns: 2,
            },
          ],
        },
        isError: false,
      },
    ]);
    // Deltas and partial results are for the live view alone.
    expect(out.filter(isPersisted).map((event) => event.type)).toEqual([
      "session.init",
      "message",
      "tool.result",
    ]);
  });

  it("strips monetary keys at any depth and leaves the rest as it was", () => {
    expect(
      withoutMoney({ a: [{ cost: 1, b: 2 }], cost: { total: 3 }, c: "cost" }),
    ).toEqual({ a: [{ b: 2 }], c: "cost" });
    expect(withoutMoney("cost")).toBe("cost");
    expect(withoutMoney(null)).toBeNull();
  });

  it("leaves the prompt to the runner, and tool results to their execution events", () => {
    expect(
      normalize([
        { type: "message_start", message: { role: "user", content: "hi" } },
        { type: "message_end", message: { role: "user", content: "hi" } },
        {
          type: "message_end",
          message: { role: "toolResult", toolCallId: "c", content: [] },
        },
        // Usage that is not four whole counts reports nothing.
        {
          type: "message_end",
          message: {
            role: "toolResult",
            content: [],
            usage: { input: 1.5, output: 1, cacheRead: 0, cacheWrite: 0 },
          },
        },
        { type: "agent_end", messages: [], willRetry: false },
        { type: "entry_appended", entry: { type: "custom" } },
        null,
        "text",
      ]),
    ).toEqual([]);
  });

  it("names a failed reply's error, and a failed or aborted compaction", () => {
    const out = normalize([
      {
        type: "message_end",
        message: { role: "assistant", content: [], stopReason: "aborted" },
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "overloaded",
        },
      },
      {
        type: "compaction_end",
        reason: "overflow",
        aborted: false,
        errorMessage: "summary failed",
      },
      { type: "compaction_end", reason: "manual", aborted: true },
    ]);
    expect(out).toMatchObject([
      { type: "session.init" },
      { type: "message", stopReason: "aborted", error: "Request aborted" },
      { type: "message", stopReason: "error", error: "overloaded" },
      {
        type: "notice",
        level: "error",
        lines: ["context compaction (overflow) failed: summary failed"],
        compaction: { trigger: "overflow" },
      },
      {
        type: "notice",
        level: "info",
        lines: ["context compaction (manual) aborted"],
      },
    ]);
  });

  it("ends every recorded reply with the message pi called final", () => {
    for (const name of ["tools", "error", "aborted", "retry", "killed"]) {
      const events = fixture(name);
      const finals = events.filter(
        (event) =>
          event.type === "message_end" &&
          (event.message as { role: string }).role === "assistant",
      );
      const messages = normalize(events).filter(
        (event) => event.type === "message",
      );
      expect(messages).toHaveLength(finals.length);
      expect(JSON.stringify(normalize(events))).not.toMatch(/cost/i);
    }
  });
});
