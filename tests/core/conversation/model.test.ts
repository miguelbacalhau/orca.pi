import { describe, expect, it } from "vitest";
import { Conversation } from "../../../src/core/conversation/api.ts";
import { converged, FakeSession, follow, settle, told } from "./fixture.ts";

/** A run with a tool call, one step at a time. */
function* aRun(s: FakeSession): Generator<string> {
  s.run(true);
  yield "agent_start";
  s.user("Look");
  yield "the user's message";
  const reply = s.assistant("On it", ["c1", "bash", { command: "ls" }]);
  s.emit("message_start", { message: { ...reply, content: [] } });
  yield "message_start";
  s.delta("text_start", 0);
  s.delta("text_delta", 0, { delta: "On " });
  yield "half a text";
  s.delta("text_delta", 0, { delta: "it" });
  s.delta("text_end", 0, { content: "On it" });
  yield "a text";
  s.delta("toolcall_start", 1, { id: "c1", toolName: "bash" });
  s.delta("toolcall_delta", 1, { delta: '{"command":' });
  yield "half a call";
  s.delta("toolcall_delta", 1, { delta: '"ls"}' });
  s.delta("toolcall_end", 1, { toolCall: (reply.content as object[])[1] });
  yield "a call";
  s.end(reply);
  yield "a reply";
  const call = { toolCallId: "c1", toolName: "bash", args: { command: "ls" } };
  const output = (text: string) => ({ content: [{ type: "text", text }] });
  s.emit("tool_execution_start", call);
  yield "a started tool";
  s.emit("tool_execution_update", { ...call, partialResult: output("a") });
  yield "a tool's output";
  s.emit("tool_execution_end", {
    ...call,
    result: output("a b"),
    isError: false,
  });
  yield "an ended tool";
  s.result("c1", "bash", "a b");
  yield "a result";
  s.emit("turn_end");
  yield "turn_end";
  s.reply("Done");
  yield "the last reply";
  s.run(false);
  yield "agent_settled";
}
const RUN = ["user: Look", "assistant: On it[bash]", "bash: a b"];
const steps = [...aRun(new FakeSession())];

describe("a conversation's record and its events", () => {
  it("shows a run once and in order at every step", async () => {
    const s = new FakeSession();
    s.user("Before");
    const c = follow(s);
    await c.attach(s);
    const seen: Record<string, string[]> = {};
    for (const step of aRun(s)) {
      const before = told(c.items);
      await settle();
      // The entries change nothing of what the events had shown.
      expect(told(c.items), step).toEqual(before);
      seen[step] = before.slice(1);
    }
    expect(seen["half a text"]).toEqual([RUN[0], "assistant: On  …"]);
    expect(seen["half a call"]).toEqual([
      RUN[0],
      "assistant: On it[bash] …",
      "bash: waits",
    ]);
    expect(seen["a started tool"]).toEqual([RUN[0], RUN[1], "bash: started"]);
    expect(seen["a tool's output"]).toEqual([RUN[0], RUN[1], "bash: a …"]);
    expect(seen["an ended tool"]).toEqual(RUN);
    expect(seen.agent_settled).toEqual([...RUN, "assistant: Done"]);
    expect(c.activity).toBeUndefined();
    // Every request but the first asks for what is new.
    expect(s.asked.slice(1).every((since) => since !== undefined)).toBe(true);
  });

  it.each(steps)("ends the same when attached after %s", async (at) => {
    const s = new FakeSession();
    s.user("Before");
    const c = follow(s);
    let attached = false;
    for (const step of aRun(s)) {
      if (step === at) {
        void c.attach(s);
        attached = true;
      }
      if (attached) {
        await settle();
        const shown = told(c.items);
        expect(new Set(shown).size, `${step}: ${shown}`).toBe(shown.length);
      }
    }
    await settle();
    expect(told(c.items)).toEqual(["user: Before", ...RUN, "assistant: Done"]);
    expect(c.activity).toBeUndefined();
    await converged(c, s);
  });

  it.each(steps)(
    "ends the same when an answer from %s comes late",
    async (at) => {
      const s = new FakeSession();
      s.user("Before");
      const c = follow(s);
      let last: string[] = [];
      for (const step of aRun(s)) {
        if (step === at) {
          s.hold();
          void c.attach(s);
          await settle();
        }
        last = told(c.items);
        expect(new Set(last).size, `${step}: ${last}`).toBe(last.length);
      }
      s.release();
      await settle();
      await settle();
      expect(told(c.items)).toEqual([
        "user: Before",
        ...RUN,
        "assistant: Done",
      ]);
      await converged(c, s);
    },
  );

  it("keeps a message the answer was too early for", async () => {
    const s = new FakeSession();
    s.user("One");
    const c = follow(s);
    s.hold();
    const read = c.attach(s);
    await settle();
    s.user("Two");
    s.release();
    // The first answer has only "One".
    await Promise.resolve();
    expect(told(c.items)).toContain("user: Two");
    await read;
    expect(told(c.items)).toEqual(["user: One", "user: Two"]);
    await converged(c, s);
  });

  it("keeps two equal messages two, and a row's identity once it is saved", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    const hub = {
      role: "custom",
      customType: "hub",
      content: "Go on",
      display: true,
    };
    s.message(hub);
    s.message(hub);
    const before = c.items.map((i) => i.id);
    await settle();
    expect(told(c.items)).toEqual(["hub: Go on", "hub: Go on"]);
    expect(c.items.map((i) => i.id)).toEqual(before);
    await converged(c, s);
  });

  it("shows each of two steers of the same instant as itself", async () => {
    const s = new FakeSession();
    const c = follow(s);
    const steer = (text: string) =>
      s.message({ role: "user", content: text, timestamp: 1000 });
    steer("first");
    s.hold();
    const read = c.attach(s);
    await settle();
    s.reply("answer");
    steer("second");
    s.release();
    await read;
    s.reply("answer2");
    await converged(c, s);
    expect(told(c.items)).toEqual([
      "user: first",
      "assistant: answer",
      "user: second",
      "assistant: answer2",
    ]);
  });

  it.each([true, false])(
    "never shows a hidden message for one that is shown (%s)",
    async (first) => {
      const s = new FakeSession();
      const c = follow(s);
      const custom = { role: "custom", customType: "x", content: "Same" };
      s.message({ ...custom, display: !first });
      s.hold();
      const read = c.attach(s);
      await settle();
      s.message({ ...custom, display: first });
      s.release();
      await read;
      await converged(c, s);
      expect(told(c.items)).toEqual(["x: Same"]);
    },
  );

  it("goes on with what it hears when the whole cannot be read, and asks once", async () => {
    const s = new FakeSession();
    s.user("One");
    const c = follow(s);
    const { entries } = s;
    let asked = 0;
    s.entries = () => {
      asked++;
      return Promise.reject(new Error("Not \x1b[2Jnow"));
    };
    await c.attach(s);
    for (const step of aRun(s)) {
      await settle();
      expect(c.problem, step).toBe("Not now");
    }
    expect(asked).toBe(1);
    expect(told(c.items)).toEqual([...RUN, "assistant: Done"]);
    s.entries = entries;
    await c.attach(s);
    expect(c.problem).toBeUndefined();
    expect(told(c.items)).toEqual(["user: One", ...RUN, "assistant: Done"]);
    // One that asks for what is new is made again.
    s.entries = () => Promise.reject(new Error("Once"));
    s.user("Two");
    await settle();
    expect(c.problem).toBe("Once");
    s.entries = entries;
    await converged(c, s);
    expect(c.problem).toBeUndefined();
  });

  it("goes on in place when the session is gone and opened again", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    s.run(true);
    s.user("Look");
    s.reply("On it", ["c1", "bash", { command: "ls" }]);
    s.emit("tool_execution_start", { toolCallId: "c1", toolName: "bash" });
    s.emit("queue_update", { steering: ["wait"], followUp: [] });
    await settle();
    const [first] = c.items;
    c.end("Pi exited with code 1");
    expect(told(c.items)).toEqual([
      "user: Look",
      "assistant: On it[bash]",
      "bash: interrupted",
      "error: Pi exited with code 1",
    ]);
    expect(c.activity).toBeUndefined();
    expect(c.queue?.steering).toEqual([]);
    // Nothing of the old one is heard any more.
    s.user("Lost");
    expect(c.items).toHaveLength(4);

    const again = new FakeSession();
    again.entriesSaved = s.entriesSaved.slice(0, 2);
    again.leaf = "e2";
    again.listener = (record) => c.read(record);
    const read = c.attach(again);
    // What was saved stays on screen while it is read again.
    expect(told(c.items)[0]).toBe("user: Look");
    await read;
    expect(c.items[0].id).toBe(first.id);
    again.user("Go on");
    await settle();
    expect(told(c.items)).toEqual([
      "user: Look",
      "assistant: On it[bash]",
      "bash: interrupted",
      "error: Pi exited with code 1",
      "user: Go on",
    ]);
  });

  it("keeps a reply that was cut short until it is attached again", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    s.user("One");
    s.emit("message_start", { message: { role: "assistant", content: [] } });
    s.delta("text_start", 0);
    s.delta("text_delta", 0, { delta: "Half" });
    c.end("Killed");
    expect(told(c.items)).toEqual([
      "user: One",
      "assistant: Half",
      "error: Killed",
    ]);
    await c.attach(s);
    await converged(c, s);
  });

  it("knows how many messages wait before it hears which", async () => {
    const s = new FakeSession();
    s.pending = 2;
    const c = follow(s);
    await c.attach(s);
    expect(c.queue).toBeUndefined();
    expect(c.facts?.pending).toBe(2);
    s.emit("queue_update", { steering: ["b"], followUp: [] });
    expect(c.queue).toEqual({ steering: ["b"], followUp: [] });
  });

  it("drops the answer of a session it no longer follows", async () => {
    const [old, now] = [new FakeSession(), new FakeSession()];
    old.user("Old");
    now.user("Now");
    const c = follow(now);
    old.hold();
    void c.attach(old);
    await settle();
    await c.attach(now);
    old.release();
    await settle();
    expect(told(c.items)).toEqual(["user: Now"]);
  });
});

describe("what a conversation shows", () => {
  it("follows the current branch, with a compaction in its place", async () => {
    const s = new FakeSession();
    const c = follow(s);
    s.user("One");
    const kept = s.save("message", {
      message: { role: "user", content: "Two", timestamp: 50 },
    });
    s.save("compaction", {
      summary: "So far",
      firstKeptEntryId: kept,
      tokensBefore: 5,
    });
    const fork = s.leaf;
    s.user("Three");
    await c.attach(s);
    expect(told(c.items)).toEqual([
      "user: Two",
      "compaction: So far",
      "user: Three",
    ]);
    s.leaf = fork;
    s.save("branch_summary", { summary: "Tried three", fromId: "e4" });
    s.user("Four");
    await settle();
    expect(told(c.items)).toEqual([
      "user: Two",
      "compaction: So far",
      "branch: Tried three",
      "user: Four",
    ]);
    // Back to what a compaction had left behind.
    s.leaf = "e1";
    await c.refresh();
    expect(told(c.items)).toEqual(["user: One"]);
    await converged(c, s);
  });

  it("hides what is not to be shown and what it does not know", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    const custom = { role: "custom", customType: "x", content: "Secret" };
    s.message({ ...custom, display: false });
    s.message({ role: "hologram", content: "?" });
    s.save("message", { message: null });
    s.save("model_change", { provider: "p", modelId: "m" });
    s.save("label", { label: 7 });
    s.save("quantum", { spin: [1, { deep: null }] });
    s.entriesSaved.push(null as never, { type: "message" }, { id: 4 } as never);
    s.save("message", {
      message: {
        role: "assistant",
        content: [null, 3, { type: "hum" }, { type: "text", text: "Hi" }],
      },
    });
    for (const record of [
      { type: "message_end" },
      { type: "message_start", message: 5 },
      { type: "message_update" },
      { type: "message_update", assistantMessageEvent: { type: "text_delta" } },
      { type: "tool_execution_update" },
      { type: "queue_update", steering: "x" },
      { type: "entry_appended" },
      { type: "extension_ui_request", method: "setWidget" },
      { type: "extension_ui_request", method: "setStatus" },
      { type: "from_the_future", items: [] },
    ])
      c.read(record);
    s.run(false);
    await settle();
    expect(told(c.items)).toEqual(["assistant: Hi"]);
    expect(JSON.stringify(c.items)).not.toContain("Secret");
  });

  it("says what the session notifies, in its place, and retries and aborts", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    const notify = (message: string, notifyType?: string) =>
      s.emit("extension_ui_request", { method: "notify", message, notifyType });
    notify("Loading");
    notify("Loaded");
    s.run(true);
    s.user("Go");
    notify("Careful", "warning");
    s.message({
      ...s.assistant("", ["c1", "read", { path: "a" }]),
      stopReason: "error",
      errorMessage: "Overloaded",
    });
    s.emit("auto_retry_start", { attempt: 1, maxAttempts: 3, delayMs: 2000 });
    expect(c.activity).toMatchObject({ kind: "retrying", attempt: 1, of: 3 });
    s.emit("auto_retry_end", {
      success: false,
      attempt: 3,
      finalError: "Overloaded",
    });
    s.emit("compaction_start", { reason: "manual" });
    expect(c.activity).toEqual({ kind: "compacting" });
    s.emit("compaction_end", { reason: "manual", aborted: true });
    s.message({
      ...s.assistant("", ["c2", "read", { path: "a" }]),
      stopReason: "aborted",
    });
    s.run(false);
    await settle();
    expect(told(c.items)).toEqual([
      "info: Loaded",
      "user: Go",
      "warning: Careful",
      "assistant: [read]",
      "read: Overloaded",
      "error: Retry failed after 3 attempts: Overloaded",
      "error: Compaction cancelled",
      "assistant: [read]",
      "read: Operation aborted",
    ]);
  });

  it("knows what the session does, and keeps its statuses but a question's", async () => {
    const s = new FakeSession();
    const c = follow(s);
    s.running = true;
    await c.attach(s);
    await settle();
    expect(c.activity).toEqual({ kind: "working" });
    s.emit("message_start", { message: { role: "assistant", content: [] } });
    s.delta("thinking_start", 0);
    expect(c.activity).toEqual({ kind: "working", doing: "thinking" });
    s.emit("tool_execution_start", { toolCallId: "a", toolName: "grep" });
    s.emit("tool_execution_start", { toolCallId: "b", toolName: "read" });
    expect(c.activity).toEqual({ kind: "working", doing: "grep, read" });
    const status = (statusKey: string, statusText?: string) =>
      s.emit("extension_ui_request", {
        method: "setStatus",
        statusKey,
        statusText,
      });
    status("orca", "build\nP1");
    status("orca.pi/question", "{}");
    expect([...c.statuses]).toEqual([["orca", "build P1"]]);
    status("orca");
    expect(c.statuses.size).toBe(0);
  });

  it("shows a command the user ran once it is asked to look", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    s.save("message", {
      message: {
        role: "bashExecution",
        command: "ls",
        output: "a\n",
        exitCode: 0,
        timestamp: 1,
      },
    });
    expect(c.items).toEqual([]);
    await c.refresh();
    expect(told(c.items)).toEqual(["$ ls: a\n"]);
  });

  it("bounds what it keeps, the newest first", async () => {
    const s = new FakeSession();
    const huge = "x".repeat(1024 * 1024);
    for (let n = 0; n < 300; n++) {
      s.reply("", [
        `c${n}`,
        "read",
        { path: "a", note: `${n}${huge.slice(0, 6e4)}` },
      ]);
      s.result(`c${n}`, "read", `${n} ${huge.slice(0, n === 299 ? 1e6 : 7e4)}`);
    }
    const c = new Conversation({ cwd: "/", onChange: () => {} });
    await c.attach(s);
    // Every text it holds, wherever that is.
    const seen = new Set<unknown>();
    const walk = (value: unknown): void => {
      if (seen.has(value) || value === s) return;
      if (typeof value === "string") seen.add(value);
      if (typeof value !== "object" || value === null) return;
      seen.add(value);
      if (value instanceof Map) for (const pair of value) walk(pair);
      else for (const part of Object.values(value)) walk(part);
    };
    walk(c);
    const size = [...seen].reduce<number>(
      (sum, text) => sum + (typeof text === "string" ? text.length : 0),
      0,
    );
    expect(size).toBeGreaterThan(16 * 1024 * 1024);
    expect(size).toBeLessThan(18 * 1024 * 1024);
    const revs = c.items.map((i) => i.rev);
    await c.refresh();
    expect(c.items.map((i) => i.rev)).toEqual(revs);
    const rows = told(c.items).filter((row) => row.startsWith("read"));
    expect(rows).toHaveLength(300);
    expect(rows[0]).toMatch(/^read: \[\d+ KB of output not kept here\]$/);
    expect(rows[299]).toMatch(/^read: 299 xxx/);
    expect(rows[299].length).toBeLessThan(70_000);
  });
});
