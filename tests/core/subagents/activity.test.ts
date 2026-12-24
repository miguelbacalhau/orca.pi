import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACTIVITY_CAP,
  liveActivity,
  stepText,
} from "../../../src/core/subagents/activity.ts";
import type {
  ContentBlock,
  MessageEvent,
  PersistedEvent,
  StopReason,
} from "../../../src/core/subagents/events.ts";
import {
  createRecording,
  readRecording,
} from "../../../src/core/subagents/recording.ts";
import {
  createTranscript,
  TEXT_CAP,
  TRANSCRIPT_BUDGET,
} from "../../../src/core/subagents/transcript.ts";

const cwd = "/work/repo";

const call = (
  name: string,
  args: Record<string, unknown> = {},
  id = "c1",
): ContentBlock => ({ type: "toolCall", id, name, arguments: args });

const reply = (
  content: ContentBlock[],
  stopReason: StopReason = "toolUse",
): MessageEvent => ({
  type: "message",
  role: "assistant",
  content,
  stopReason,
});

const result = (name: string, isError = false, id = "c1", text = "") => ({
  type: "tool.result" as const,
  callId: id,
  name,
  content: [{ type: "text" as const, text }],
  isError,
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function agent() {
  const reducer = createTranscript({ id: "a" });
  return {
    reducer,
    live: { status: "running" as const, cwd, transcript: reducer.transcript },
  };
}

describe("stepText", () => {
  const said = (name: string, args: Record<string, unknown>) =>
    stepText(reply([call(name, args)]), cwd);

  it.each([
    ["Read", { file_path: `${cwd}/src/a.ts` }, "read", { path: "src/a.ts" }],
    [
      "Edit",
      { file_path: `${cwd}/a.ts`, old_string: "a", new_string: "b" },
      "edit",
      { path: `${cwd}/a.ts`, edits: [] },
    ],
    [
      "Write",
      { file_path: "/else/a.ts", content: "" },
      "write",
      { path: "/else/a.ts", content: "" },
    ],
    ["Bash", { command: "ls -a" }, "bash", { command: "ls -a" }],
    ["Grep", { pattern: "x+", glob: "*.ts" }, "grep", { pattern: "x+" }],
    ["Glob", { pattern: "*.ts" }, "find", { pattern: "*.ts" }],
  ])("says Claude's %s as Pi's own", (claude, args, pi, piArgs) => {
    const text = said(claude, args);
    expect(text).toMatch(/^[A-Z][a-z]+ \S/);
    expect(said(pi, piArgs)).toBe(text);
    expect(stepText(result(claude), cwd)).toBe(stepText(result(pi), cwd));
  });

  it("says what Claude's web tools look for", () => {
    expect(said("WebSearch", { query: "node lts" })).toBe("WebSearch node lts");
    expect(said("WebFetch", { url: "https://nodejs.org", prompt: "x" })).toBe(
      "WebFetch https://nodejs.org",
    );
    expect(said("WebFetch", { url: 1 })).toBe("WebFetch");
  });

  it("names a tool alone when it is not known, or its arguments are not its own", () => {
    expect(said("obj_task_done", { path: "a" })).toBe("obj_task_done");
    expect(said("constructor", {})).toBe("constructor");
    expect(said("Read", { file_path: 1 })).toBe("Read");
    expect(said("read", { path: {} })).toBe("Read");
    expect(said("Grep", { pattern: "x", glob: { toString: 1 } })).toBe(
      "Grep x",
    );
  });

  it("is one short line, safe to draw", () => {
    expect(said("bash", { command: "a \u001b[31mb\u001b[0m\u0007\n\tc" })).toBe(
      "Bash a b c",
    );
    const long = said("bash", { command: "🎉".repeat(500) }) ?? "";
    expect([...long]).toHaveLength(ACTIVITY_CAP);
    expect(long.endsWith("🎉…")).toBe(true);
  });
});

describe("live and recorded", () => {
  it("say the same, but that a call still running is known only live", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-activity-"));
    dirs.push(dir);
    const recording = createRecording(dir, {
      harness: "pi",
      agent: "a",
      description: "",
      cwd,
    });
    const { reducer, live } = agent();
    const steps: [PersistedEvent, string, string?][] = [
      [reply([{ type: "thinking", thinking: "hm" }]), "thinking"],
      [
        reply([
          { type: "text", text: "Looking." },
          call("Read", { file_path: `${cwd}/a.ts` }),
          call("bash", { command: "ls" }, "c2"),
        ]),
        "Bash ls",
      ],
      [result("Read"), "Read finished", "Bash ls"],
      [result("bash", true, "c2"), "Bash failed"],
      [{ type: "notice", level: "stderr", lines: ["hm"] }, "Bash failed"],
      [reply([]), "Bash failed"],
      [
        reply([
          call("bash", { command: "pwd" }, "c3"),
          { type: "text", text: "Done." },
        ]),
        "Bash pwd",
      ],
      [reply([call("bash", {}, "c4")], "error"), "Bash failed"],
      [reply([], "error"), "reply failed"],
      [reply([{ type: "text", text: "Done." }], "stop"), "replied"],
    ];
    try {
      for (const [event, text, whileLive = text] of steps) {
        recording.write(event);
        reducer.apply(event);
        expect(readRecording(recording.file)?.activity?.text).toBe(text);
        expect(liveActivity(live)).toBe(whileLive);
      }
    } finally {
      recording.end({ status: "completed", exitCode: 0 });
    }
    expect(liveActivity({ ...live, status: "completed" })).toBeUndefined();
  });
});

describe("liveActivity", () => {
  it("follows a reply as it streams, naming no half of a path", () => {
    const { reducer, live } = agent();
    expect(liveActivity(live)).toBeUndefined();
    reducer.apply({ type: "session.input", prompt: "go", cwd });
    expect(liveActivity(live)).toBeUndefined();
    reducer.apply({
      type: "message.start",
      content: [{ type: "text", text: "Lo" }],
    });
    expect(liveActivity(live)).toBe("writing a reply");
    reducer.apply({
      type: "message.delta",
      index: 1,
      block: call("read", { path: "src/a" }),
    });
    expect(liveActivity(live)).toBe("Read");
    reducer.apply(reply([call("read", { path: "src/a.ts" })]));
    expect(liveActivity(live)).toBe("Read src/a.ts");
  });

  it("goes by the last call, until its result", () => {
    const { reducer, live } = agent();
    const first = { command: "one" };
    reducer.apply(
      reply([call("bash", first), call("bash", { command: "two" }, "c2")]),
    );
    reducer.apply({
      type: "tool.start",
      callId: "c1",
      name: "bash",
      args: first,
    });
    expect(liveActivity(live)).toBe("Bash two");
    reducer.apply({ type: "tool.update", callId: "c2", content: [] });
    expect(liveActivity(live)).toBe("Bash two");
    reducer.apply(result("bash", true, "c2"));
    expect(liveActivity(live)).toBe("Bash failed");
  });

  it("goes by the last call, whatever results the budget dropped", () => {
    const { reducer, live } = agent();
    const text = "r".repeat(TEXT_CAP);
    for (let i = 0; i < TRANSCRIPT_BUDGET / TEXT_CAP; i++) {
      reducer.apply(reply([call("read", { path: "a" }, `r${i}`)]));
      reducer.apply(result("read", false, `r${i}`, text));
    }
    reducer.apply(reply([call("bash", { command: "ls" }, "last")]));
    reducer.apply(result("bash", true, "last", text));
    expect(JSON.stringify(reducer.transcript.entries)).toContain(
      "[payload dropped",
    );
    expect(liveActivity(live)).toBe("Bash failed");
  });
});
