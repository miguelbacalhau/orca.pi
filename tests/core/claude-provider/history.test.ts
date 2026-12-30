import type { Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  rebuilt,
  shown,
  toolAlias,
  transcript,
  turns,
  userContent,
} from "../../../src/core/claude-provider/history.ts";
import { assistant, toolResult, user } from "./fixture.ts";

const MODEL = "claude-haiku-5-5";
const convert = (messages: Message[]) => turns(shown(messages), MODEL);

describe("a conversation as Claude Code's", () => {
  it("answers every call right after it, saying so of one Pi never answered", () => {
    expect(
      convert([
        user("go"),
        assistant([
          { type: "toolCall", id: "a", name: "read", arguments: { path: "x" } },
          { type: "toolCall", id: "b", name: "bash", arguments: {} },
        ]),
        toolResult("b", "done"),
        toolResult("stray", "of no call"),
        user("and?"),
      ]),
    ).toEqual([
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "a",
            name: "mcp__pi__read",
            input: { path: "x" },
          },
          { type: "tool_use", id: "b", name: "mcp__pi__bash", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "b",
            content: [{ type: "text", text: "done" }],
            is_error: false,
          },
          {
            type: "tool_result",
            tool_use_id: "a",
            content: [{ type: "text", text: "No result was recorded." }],
            is_error: true,
          },
          { type: "text", text: "and?" },
        ],
      },
    ]);
  });

  it("leaves out answers that failed or were stopped, and empty text", () => {
    expect(
      convert([
        user("one"),
        assistant([{ type: "text", text: "half" }], { stopReason: "aborted" }),
        assistant([{ type: "text", text: "" }], { stopReason: "error" }),
        user("two"),
      ]),
    ).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "one\n\n" },
          { type: "text", text: "two" },
        ],
      },
    ]);
  });

  it("keeps the messages it is told at once apart, and each as it was", () => {
    const [line, yes] = [user("[Orca] Plan 2 waits."), user("yes")];
    const apart = [
      { type: "text", text: "[Orca] Plan 2 waits.\n\n" },
      { type: "text", text: "yes" },
    ];
    expect(userContent([], [line, yes])).toEqual(apart);
    expect(rebuilt([line, yes], MODEL).prompt).toEqual(apart);
    expect(userContent([], [yes])).toEqual([{ type: "text", text: "yes" }]);
    expect(yes.content).toBe("yes");
  });

  it("keeps the thinking of the same model alone, with its signature", () => {
    const thinking = [
      { type: "thinking" as const, thinking: "hm", thinkingSignature: "sig" },
      {
        type: "thinking" as const,
        thinking: "",
        thinkingSignature: "sealed",
        redacted: true,
      },
      { type: "thinking" as const, thinking: "unsigned" },
      { type: "text" as const, text: "yes" },
    ];
    const content = (message: Message) => convert([user("?"), message])[1];
    expect(content(assistant(thinking))?.content).toEqual([
      { type: "thinking", thinking: "hm", signature: "sig" },
      { type: "redacted_thinking", data: "sealed" },
      { type: "text", text: "yes" },
    ]);
    const plain = [{ type: "text", text: "yes" }];
    expect(
      content(assistant(thinking, { model: "claude-opus-5-6" }))?.content,
    ).toEqual(plain);
    expect(
      content(assistant(thinking, { provider: "anthropic" }))?.content,
    ).toEqual(plain);
  });

  it("puts a failed call's pictures after all the results", () => {
    const image = {
      type: "image" as const,
      data: "AAAA",
      mimeType: "image/png",
    };
    const shot = {
      ...toolResult("a", "broke"),
      content: [{ type: "text" as const, text: "broke" }, image],
    };
    const results = (isError: boolean) =>
      convert([
        user("go"),
        assistant([
          { type: "toolCall", id: "a", name: "read", arguments: {} },
          { type: "toolCall", id: "b", name: "read", arguments: {} },
        ]),
        { ...shot, isError },
        toolResult("b", "B"),
      ]).at(-1)?.content;
    expect(results(true)?.map((block) => block.type)).toEqual([
      "tool_result",
      "tool_result",
      "image",
    ]);
    expect(results(false)).toHaveLength(2);
    expect(results(false)?.[0]?.content).toMatchObject([
      { type: "text" },
      { type: "image" },
    ]);
  });

  it("gives a name or an id Claude Code cannot take a stable one", () => {
    expect(toolAlias("obj_context")).toBe("obj_context");
    const long = `server.tool ${"x".repeat(80)}`;
    expect(toolAlias(long)).toMatch(/^[A-Za-z0-9_-]{50}$/);
    expect(toolAlias(long)).toBe(toolAlias(long));
    expect(toolAlias(`${long}y`)).not.toBe(toolAlias(long));
    const id = `call_1|${"f".repeat(400)}`;
    const [, call, result] = convert([
      user("go"),
      assistant([{ type: "toolCall", id, name: "read", arguments: {} }]),
      toolResult(id, "ok"),
    ]);
    expect(call?.content[0]?.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(result?.content[0]?.tool_use_id).toBe(call?.content[0]?.id);
  });
});

describe("a rebuilt session", () => {
  const call = assistant([
    { type: "toolCall", id: "a", name: "read", arguments: {} },
  ]);

  it("resumes what came before the user's last words, and is asked those", () => {
    const { history, prompt } = rebuilt(
      shown([
        user("one"),
        assistant([{ type: "text", text: "1" }]),
        user("two"),
      ]),
      MODEL,
    );
    expect(history.map((turn) => turn.role)).toEqual(["user", "assistant"]);
    expect(prompt).toEqual([{ type: "text", text: "two" }]);
  });

  it("resumes the turn itself when tool results come last, words after them included", () => {
    const { history, prompt } = rebuilt(
      shown([user("go"), call, toolResult("a", "ok"), user("also")]),
      MODEL,
    );
    expect(prompt).toBeUndefined();
    expect(history.at(-1)?.content.map((block) => block.type)).toEqual([
      "tool_result",
      "text",
    ]);
  });

  it("asks to go on after an answer nothing followed", () => {
    const { history, prompt } = rebuilt(
      shown([user("go"), assistant([{ type: "text", text: "half" }])]),
      MODEL,
    );
    expect(history).toHaveLength(2);
    expect(prompt).toEqual([{ type: "text", text: "Continue." }]);
  });

  it("is written as one chain of entries under one session", () => {
    const lines = transcript(
      turns(shown([user("go"), call, toolResult("a", "ok")]), MODEL),
      { id: "s", cwd: "/r", model: MODEL, version: "2.1.355" },
    )
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map((line) => line.type)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    expect(lines.map((line) => line.parentUuid)).toEqual([
      null,
      lines[0].uuid,
      lines[1].uuid,
    ]);
    expect(new Set(lines.map((line) => line.sessionId))).toEqual(
      new Set(["s"]),
    );
    expect(lines[1].message).toMatchObject({
      model: MODEL,
      stop_reason: "tool_use",
    });
  });
});
