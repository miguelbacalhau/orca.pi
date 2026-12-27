import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RpcRecord } from "../../../src/core/rpc/api.ts";
import { isHubPrompt } from "../../../src/workflows/orca/objective-child.ts";
import { conversationsOf } from "../../../src/workflows/orca/objective-conversations.ts";
import {
  type ObjectiveSession,
  replyExcerpt,
} from "../../../src/workflows/orca/objective-host.ts";
import {
  ObjectiveOwner,
  sessionLock,
} from "../../../src/workflows/orca/objective-owner.ts";
import {
  executorLock,
  loadObjective,
  loadPlan,
  objectiveDir,
  saveResearch,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  alive,
  ENTRY,
  type HostFixture,
  hostFixture,
  notified,
  PI,
} from "./host-fixture.ts";
import { BASE } from "./objective-fixture.ts";

/**
 * The host against real `pi --mode rpc` children. Each is started once and
 * used by every case that only talks to it.
 */
let f: HostFixture;
let hub: ReturnType<HostFixture["hub"]>;
let key: string;
let session: ObjectiveSession;
const wait = { interval: 10 };

beforeAll(async () => {
  f = await hostFixture();
  key = await f.objective("Two files", true);
  hub = f.hub();
  session = hub.open(key);
  await session.ready;
});
afterAll(() => f.cleanup());

const settled = (events = hub.events, of = session) =>
  events.filter(
    (e) =>
      e.session === of &&
      e.type === "record" &&
      e.record.type === "agent_settled",
  ).length;
/** Runs `send` and waits until the run it starts is over. */
async function run(send: () => Promise<unknown>) {
  const before = settled();
  await send();
  await vi.waitFor(() => expect(settled()).toBeGreaterThan(before), wait);
}
const call = (...calls: [string, object][]) => JSON.stringify(calls);
/** The text of the last tool result of the conversation. */
async function lastResult(): Promise<string> {
  const { entries } = await session.entries();
  const results = entries.flatMap((e) => {
    const m = e.message as
      | { role: string; content: { text: string }[] }
      | undefined;
    return m?.role === "toolResult" ? [m.content[0].text] : [];
  });
  return results.at(-1) ?? "";
}

describe("an objective's session", () => {
  it("takes its objective by itself, without a model turn, and says each step", async () => {
    const states = hub.events
      .filter((e) => e.type === "state")
      .map((e) => e.type);
    expect(states.length).toBeGreaterThan(0);
    expect(session.state).toEqual({ name: "ready" });
    expect(f.pid(key)).not.toBe(process.pid);
    expect(f.journal(key)).toContain("provisioned");
    const { entries } = await session.entries();
    expect(entries.filter((e) => e.type === "message")).toEqual([]);
    // A build may end before it said anything: that it ended is told.
    const cleared = hub.events.findIndex(
      (e) =>
        e.type === "record" &&
        e.record.statusKey === "orca" &&
        e.record.statusText === undefined,
    );
    expect(hub.events[cleared + 1]?.type).toBe("activity");
    // Nothing of the handshake is left for a view to draw.
    expect(
      JSON.stringify(hub.events.map((e) => e.type === "record" && e.record)),
    ).not.toContain('\\"token\\"');
  });

  it("is the one that runs however often it is opened", () => {
    expect(hub.open(key)).toBe(session);
    expect(hub.open(key).generation).toBe(1);
  });

  it("goes to one of two hubs that open it at once, and the other learns whose it is", async () => {
    const contested = await f.objective("Contested thing");
    const sessions = [f.hub(), f.hub()].map((h) => h.open(contested));
    const results = await Promise.allSettled(sessions.map((s) => s.ready));
    expect(results.map((r) => r.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const loser = results.find((r) => r.status === "rejected");
    // One of the two is told before it starts a Pi on the same conversation.
    expect(String(loser?.reason)).toContain(
      `is being opened by another Pi session (pid ${process.pid})`,
    );
    const late = f.hub().open(contested);
    await expect(late.ready).rejects.toThrow(
      `is owned by another Pi session (pid ${f.pid(contested)}`,
    );
    const lost = sessions.find((s) => s.state.name !== "ready");
    await lost?.ended;
    expect(lost?.state.name).toBe("failed");
    await Promise.all(sessions.map((s) => s.stop()));
  });

  it("counts what the user typed as the user's, and never what the hub says", async () => {
    const build = call(["obj_start", { objective: key, until: "P9" }]);
    await run(() => session.fromHub(build));
    expect(await lastResult()).toContain("Not started: a build starts only");
    const { entries } = await session.entries();
    expect(entries).toContainEqual(
      expect.objectContaining({
        type: "custom_message",
        customType: "orca:hub",
        details: { id: expect.any(String), summary: build },
      }),
    );
    expect(JSON.stringify(entries)).not.toContain('"role":"user"');
    // The same words from the user get past that check, to the loop's own.
    await run(() => session.fromUser(build));
    expect(await lastResult()).toContain("P9");
    // A command in a message of the hub's is only text.
    await run(() => session.fromHub("/boom"));
    await expect(session.fromUser("\0orca.pi/hub eA==")).rejects.toThrow(
      "Not a message a user can type",
    );
  });

  it("hands on the question the user had before them right before their words, and leaves nothing of a send that failed or was overtaken", async () => {
    const child = (
      session as unknown as {
        child: { prompt(text: string, how?: unknown): Promise<unknown> };
      }
    ).child;
    const real = child.prompt.bind(child);
    /** What reaches the session's Pi, in order; a request as what it asks. */
    const reached: (string | object)[] = [];
    /** The words that Pi does not take, and those it takes only at `take`. */
    let refuses: string | undefined;
    let holds: string | undefined;
    let take = (): void => {};
    const prompt = vi.spyOn(child, "prompt").mockImplementation((text, how) => {
      if (!isHubPrompt(text)) {
        reached.push(text);
        if (text === holds)
          return new Promise((done) => {
            take = () => done("handled");
          });
        return text === refuses
          ? Promise.reject(new Error("Compacting"))
          : Promise.resolve("handled");
      }
      const encoded = text.slice(text.indexOf(" ") + 1);
      reached.push(JSON.parse(Buffer.from(encoded, "base64").toString()).asked);
      return real(text, how);
    });
    const handed = (words: string, question?: string) => ({
      sent: { words, ...(question ? { question } : {}) },
    });
    try {
      // Without one nothing is said: what its chat shows is not this hub's to say.
      await session.fromUser("hello");
      await session.fromUser("go", undefined, "q1");
      expect(reached).toEqual(["hello", handed("go", "q1"), "go"]);
      // Pi does not take the words: the question it was told stays there, so
      // the next ones say theirs first, were it none.
      reached.length = 0;
      refuses = "go";
      await expect(session.fromUser("go", undefined, "q1")).rejects.toThrow(
        "Compacting",
      );
      refuses = undefined;
      await session.fromUser("go");
      await session.fromUser("go");
      expect(reached).toEqual([
        handed("go", "q1"),
        "go",
        handed("go"),
        "go",
        "go",
      ]);
      // Two at once: nothing comes between a question and its words.
      reached.length = 0;
      await Promise.all([
        session.fromUser("first", undefined, "q1"),
        session.fromUser("second"),
        session.fromUser("third", "followUp", "q2"),
      ]);
      expect(reached).toEqual([
        handed("first", "q1"),
        "first",
        "second",
        handed("third", "q2"),
        "third",
      ]);
      // Pi takes an earlier one only after it refused a later one, whose
      // question is the one it was told last: that is still not settled.
      reached.length = 0;
      refuses = "late";
      holds = "early";
      const early = session.fromUser("early", undefined, "q1");
      await expect(session.fromUser("late", undefined, "q2")).rejects.toThrow(
        "Compacting",
      );
      take();
      await early;
      refuses = undefined;
      await session.fromUser("late");
      expect(reached).toEqual([
        handed("early", "q1"),
        "early",
        handed("late", "q2"),
        "late",
        handed("late"),
        "late",
      ]);
    } finally {
      prompt.mockRestore();
    }
  });

  it("has what the user asked of it underway until it answered, but for what only reads", async () => {
    const child = (
      session as unknown as {
        child: { request(command: { type: string }): Promise<unknown> };
      }
    ).child;
    const real = child.request.bind(child);
    /** The answers that are held back, by the request's type. */
    const held = new Map<string, (answer: unknown) => void>();
    const request = vi
      .spyOn(child, "request")
      .mockImplementation((command) =>
        ["set_model", "compact", "abort"].includes(command.type)
          ? new Promise((done) => held.set(command.type, done))
          : real(command),
      );
    try {
      expect(session.handing).toBe(false);
      // A model whose check is slow, a compaction that is not heard to run yet.
      const model = session.control("set_model", {
        provider: "p",
        modelId: "m",
      });
      expect(session.handing).toBe(true);
      const compact = session.control("compact");
      held.get("set_model")?.({});
      await model;
      expect(session.handing).toBe(true);
      held.get("compact")?.({});
      await compact;
      expect(session.handing).toBe(false);
      const abort = session.abort();
      expect(session.handing).toBe(true);
      held.get("clear_queue")?.({});
      held.get("abort")?.({});
      await abort;
      expect(session.handing).toBe(false);
      // What only reads cuts nothing off.
      const read = session.control("get_commands");
      expect(session.handing).toBe(false);
      await read;
      // One that failed is over too.
      request.mockRejectedValueOnce(new Error("No such model"));
      await expect(session.control("cycle_model")).rejects.toThrow("No such");
      expect(session.handing).toBe(false);
    } finally {
      request.mockRestore();
    }
  });

  it("ends a slash command with its handler, and fails it when that threw", async () => {
    await expect(session.fromUser("/boom")).rejects.toThrow("It broke");
    await expect(session.fromUser("/obj status")).resolves.toBe("handled");
    expect(notified(hub.events, session).at(-1)).toContain("Two files");
  });

  it("stays where it is and on its objective, each refusal one line", async () => {
    const file = f.conversation(key);
    const other = await f.objective("Other thing");
    for (const line of [
      "/git worktree switch main",
      `/obj open ${other}`,
      "/obj new Something else",
      "/obj archive",
    ]) {
      const before = notified(hub.events, session).length;
      await session.fromUser(line);
      const said = notified(hub.events, session).slice(before);
      expect(said, line).toEqual([
        "This session belongs to its objective and stays on it: do that in the main session.",
      ]);
    }
    expect(f.pid(key)).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(f.repo.root, "orca-something-else"))).toBe(
      false,
    );
    // Its conversation is still the one that is saved, and Pi's own way out is shut.
    await run(() => session.fromUser("Still here"));
    expect(fs.readFileSync(file, "utf8")).toContain("Still here");
    // No copy of the conversation is left where the switch would have gone:
    // there are only the recordings, which are no sessions of Pi's.
    expect(
      fs
        .readdirSync(path.join(f.agentDir, "sessions"), { recursive: true })
        .filter((name) => String(name).endsWith(".jsonl"))
        .filter((name) => !String(name).startsWith(`orca${path.sep}`)),
    ).toEqual([]);
  });

  it("shows its questions, takes the user's answer, and withdraws one that is aborted", async () => {
    const ask = call([
      "question",
      {
        objective: key,
        question: "Which size?",
        options: [{ label: "Small" }, { label: "Large" }],
      },
    ]);
    const asked = async () => {
      await vi.waitFor(() => expect(session.questions).toHaveLength(1), wait);
      return session.questions[0];
    };
    await run(async () => {
      await session.fromUser(ask);
      const { question, request } = await asked();
      expect(question).toMatchObject({ kind: "pick", objective: key });
      expect(() => session.answer(request, "Medium")).toThrow("Not an answer");
      expect(session.answer(request, "Large")).toBe(true);
      expect(session.answer(request, "Large")).toBe(false);
    });
    expect(await lastResult()).toContain("Large");
    expect(session.reply).toMatchObject({ says: "ok", read: false });
    session.reply = undefined;
    await run(async () => {
      await session.fromUser(ask);
      const { request } = await asked();
      await session.fromUser("Never mind");
      expect(await session.abort()).toEqual({
        steering: ["Never mind"],
        followUp: [],
      });
      await vi.waitFor(() => expect(session.questions).toEqual([]), wait);
      expect(session.answer(request, "Large")).toBe(false);
    });
    // A turn that was aborted replied nothing.
    expect(session.reply).toBeUndefined();
  });

  it("keeps the reply each turn ended with, and none of one that failed", async () => {
    await run(() => session.fromUser("Hello"));
    const first = session.reply;
    expect(first).toMatchObject({ says: "ok", read: false });
    // Unread, it stays so, whatever comes of the hub's next message.
    await run(() => session.fromHub(call(["fail", {}])));
    expect(session.reply).toBe(first);
    await run(() => session.fromHub("Hello again"));
    expect(session.reply?.id).not.toBe(first?.id);
    if (session.reply) session.reply.read = true;
    await run(() => session.fromUser(call(["fail", {}])));
    expect(session.reply).toBeUndefined();
  });

  it("counts what was read before its turn was over, and nothing of one aborted then", () => {
    // Pi compacts between the message and the end of the turn.
    const host = session as unknown as { keepRun(record: RpcRecord): boolean };
    const hear = (record: RpcRecord) => host.keepRun(record);
    const says = (text: string) => {
      hear({ type: "agent_start" });
      const content = [{ type: "text", text }];
      hear({
        type: "message_end",
        message: { role: "assistant", stopReason: "stop", content },
      });
    };
    says("One");
    if (session.ending) session.ending.read = true;
    hear({ type: "agent_settled", aborted: false });
    expect(session.reply).toMatchObject({ says: "One", read: true });
    says("Two");
    hear({ type: "agent_settled", aborted: false });
    const unread = session.reply;
    expect(unread).toMatchObject({ says: "Two", read: false });
    // When it was said is the host's to know: it hears it, whoever listens.
    expect(Date.now() - (unread?.at ?? 0)).toBeLessThan(60_000);
    says("Three");
    hear({ type: "agent_settled", aborted: true });
    expect(session.reply).toBe(unread);
  });

  it.each([
    ["Done.", "Done."],
    ["x".repeat(400), `${"x".repeat(299)}…`],
    ["", ""],
  ])(
    "shows a reply by a line of %j, and none that did not end well",
    (text, says) => {
      const content = [{ type: "text" as const, text }];
      expect(replyExcerpt({ content, stopReason: "stop" })).toBe(says);
      for (const stopReason of ["error", "aborted", "toolUse"] as const)
        expect(replyExcerpt({ content, stopReason })).toBeUndefined();
    },
  );

  it("takes the excerpt of a reply in parts", () => {
    const content = ["Which one?", "Tell me."].map((text) => ({
      type: "text" as const,
      text,
    }));
    expect(replyExcerpt({ content, stopReason: "stop" })).toBe("Which one?");
  });

  it("holds the hub's message until the user's run has settled, one cut short included", async () => {
    // A reply cut by its length answers nothing: the user is still behind
    // that run where it ends.
    const at = hub.events.length;
    await session.fromUser(
      call(
        [
          "question",
          {
            objective: key,
            question: "Which?",
            options: [{ label: "A" }, { label: "B" }],
          },
        ],
        ["cut", {}],
      ),
    );
    await vi.waitFor(() => expect(session.questions).toHaveLength(1), wait);
    const build = call(["obj_start", { objective: key, until: "P9" }]);
    let delivered = 0;
    const before = hub.events.length;
    const sent = [build, "And this"].map((text) =>
      session.fromHub(text).then(() => {
        delivered++;
      }),
    );
    // That one waits is said at once, to whoever shows what the session does.
    expect(session.queued).toHaveLength(2);
    expect(
      hub.events
        .slice(before)
        .filter((e) => e.session === session && e.type === "activity"),
    ).toHaveLength(2);
    // They hold up nothing else: a command, a prompt, the answer.
    await session.fromUser("/obj status");
    await session.fromUser("Steer this");
    expect(delivered).toBe(0);
    session.answer(session.questions[0].request, "A");
    await Promise.all(sent);
    await vi.waitFor(() => expect(settled(hub.events.slice(at))).toBe(3), wait);
    expect(await lastResult()).toContain("Not started: a build starts only");
    const { entries } = await session.entries();
    expect(JSON.stringify(entries)).toContain('"stopReason":"length"');
  });

  it("says that a hub's message was delivered only once it is saved, and fails one the session ends before", async () => {
    const file = f.conversation(key);
    await session.fromHub("Is it there?");
    expect(fs.readFileSync(file, "utf8")).toContain("Is it there?");
    await vi.waitFor(
      async () =>
        expect(
          JSON.stringify((await session.entries()).entries.at(-1)),
        ).toContain('"assistant"'),
      wait,
    );
    const ask = call([
      "question",
      {
        objective: key,
        question: "Which?",
        options: [{ label: "A" }, { label: "B" }],
      },
    ]);
    // An abort ends the run it waits for, and it is delivered.
    await session.fromUser(ask);
    await vi.waitFor(() => expect(session.questions).toHaveLength(1), wait);
    const after = session.fromHub("After the abort");
    await session.abort();
    await after;
    await vi.waitFor(
      async () =>
        expect(
          JSON.stringify((await session.entries()).entries.at(-1)),
        ).toContain('"assistant"'),
      wait,
    );
    await session.fromUser(ask);
    await vi.waitFor(() => expect(session.questions).toHaveLength(1), wait);
    const lost = expect(session.fromHub("Never seen")).rejects.toThrow(
      "before the hub's message was delivered",
    );
    // It was read before the input closes: this is answered after it.
    await session.entries();
    await session.stop();
    await lost;
    expect(fs.readFileSync(file, "utf8")).not.toContain("Never seen");
    session = hub.open(key);
    await session.ready;
    await run(() => session.fromUser("Back again"));
  });

  it("fails a held hub's message at once when the session is reloaded, and goes on", async () => {
    await session.fromUser(
      call([
        "question",
        {
          objective: key,
          question: "Which?",
          options: [{ label: "A" }, { label: "B" }],
        },
      ]),
    );
    await vi.waitFor(() => expect(session.questions).toHaveLength(1), wait);
    const lost = expect(session.fromHub("Lost in a reload")).rejects.toThrow(
      "before the hub's message was delivered",
    );
    // It reloads the moment the run is over, before the message's turn.
    const reloaded = session.fromUser("/again");
    await session.entries();
    session.answer(session.questions[0].request, "A");
    await reloaded;
    await lost;
    await vi.waitFor(() => expect(session.state.name).toBe("ready"), wait);
    const { entries } = await session.entries();
    expect(JSON.stringify(entries)).not.toContain("Lost in a reload");
    expect(JSON.stringify(entries)).not.toContain("orca.pi/hub");
    await run(() => session.fromHub("After the reload"));
  });

  it("reads on from an entry", async () => {
    const { leafId } = await session.entries();
    await run(() => session.fromUser("One more"));
    const { entries } = await session.entries(leafId ?? undefined);
    expect(
      entries.map((e) => (e.message as { role: string } | undefined)?.role),
    ).toEqual(["user", "assistant"]);
  });

  it("records the stop of a build when it is stopped, and restores its conversation", async () => {
    await session.fromUser("/obj start");
    expect(notified(hub.events, session).at(-1)).toMatch(/^Build started/);
    // The answer to a command waits as long as the user does.
    let over = false;
    const stopping = session.fromUser("/ask").finally(() => {
      over = true;
    });
    await vi.waitFor(() => expect(session.questions).toHaveLength(1), wait);
    expect(session.questions[0].question?.kind).toBe("confirm");
    expect(over).toBe(false);
    const { entries } = await session.entries();
    const pid = f.pid(key);

    await session.stop();
    // Its question was withdrawn, so its handler ended.
    await expect(stopping).resolves.toBe("handled");
    expect(session.state).toEqual({ name: "exited", reason: "Stopped" });
    expect(session.questions).toEqual([]);
    expect(alive(pid)).toBe(false);
    expect(f.journal(key).at(-1)).toBe("executor-stopped");
    expect(fs.existsSync(executorLock(f.repo, key))).toBe(false);
    await expect(session.fromUser("Hello")).rejects.toThrow("Stopped");

    const started = f.journal(key).filter((t) => t === "executor-started");
    session = hub.open(key);
    expect(session.generation).toBe(3);
    await session.ready;
    const restored = (await session.entries()).entries;
    expect(restored.slice(0, entries.length)).toEqual(entries);
    // Nothing goes on by itself.
    expect(restored.filter((e) => e.type === "message")).toHaveLength(
      entries.filter((e) => e.type === "message").length,
    );
    expect(f.journal(key).filter((t) => t === "executor-started")).toEqual(
      started,
    );
  });

  it("reports a crash with its reason, withdraws its questions, and starts nothing again", async () => {
    await session.fromUser("/obj start");
    void session.fromUser("/ask").catch(() => {});
    await vi.waitFor(() => expect(session.questions).toHaveLength(1), wait);
    process.kill(f.pid(key), "SIGKILL");
    await session.ended;
    expect(session.state).toEqual({
      name: "exited",
      reason: "The session was killed by signal 9",
    });
    expect(session.questions).toEqual([]);
    expect(hub.host.get(f.repo, key)).toBe(session);
    // Its lease has to go stale first, and whoever opens it is told so.
    const early = hub.open(key);
    await expect(early.ready).rejects.toThrow("try again in about");
    for (const lock of [sessionLock(f.repo, key), executorLock(f.repo, key)])
      f.expire(lock);
    session = hub.open(key);
    await session.ready;
    expect((await session.entries()).entries.length).toBeGreaterThan(0);
  });

  it("kills one that does not stop in time, and the shell command it runs", async () => {
    const pid = f.pid(key);
    const file = path.join(f.agentDir, "shell");
    await session.fromUser(
      call(["bash", { command: `echo $$ > '${file}'; sleep 300 & wait` }]),
    );
    await vi.waitFor(
      () => expect(fs.readFileSync(file, "utf8")).toMatch(/\d+\n/),
      wait,
    );
    const shell = Number(fs.readFileSync(file, "utf8"));
    process.kill(pid, "SIGSTOP");
    await session.stop(200);
    expect(session.state).toEqual({
      name: "exited",
      reason: "Killed: it did not stop in time",
    });
    expect(alive(pid)).toBe(false);
    expect(alive(-shell)).toBe(false);
  });

  it("sends nothing before the session owns its objective", async () => {
    const fresh = await f.objective("Fresh thing");
    const first = hub.open(fresh);
    await expect(first.fromUser("/obj status")).rejects.toThrow(
      "still starting",
    );
    await expect(first.fromHub("Hello")).rejects.toThrow("still starting");
    await expect(first.abort()).rejects.toThrow("still starting");
    await first.ready;
    await first.fromUser("/obj status");
    await first.stop();
  });

  it("starts anew on another conversation, the one before kept, and goes on from the records", async () => {
    const key = await f.objective("Files in twos", true);
    fs.rmSync(path.join(objectiveDir(f.repo, key), "plan.json"));
    const mine = f.hub();
    const idle = (of: ObjectiveSession) =>
      vi.waitFor(() => expect(of.busy || of.handing).toBe(false), wait);
    const chat = async (of: ObjectiveSession) =>
      JSON.stringify((await of.entries()).entries);
    // This hub created it: its first session begins with the research.
    mine.host.created(f.repo, key);
    const first = mine.open(key);
    await first.ready;
    await vi.waitFor(
      async () => expect(await chat(first)).toContain("call obj_research"),
      wait,
    );
    await idle(first);
    // A plan waits for the user.
    await first.fromUser(call(["obj_plan", { objective: key }]));
    await vi.waitFor(() => expect(first.asked).toHaveLength(1), wait);
    const [question] = first.asked;
    await idle(first);
    const old = f.conversation(key);
    const pid = f.pid(key);

    const next = mine.host.renew(
      {
        repo: f.repo,
        key,
        hub: f.bare.main,
        logs: f.logs,
        entry: ENTRY,
        pi: PI,
      },
      loadObjective(f.repo, key).worktree,
    );
    // The file is there at once, and the one before is the old session's.
    const file = f.conversation(key);
    expect(conversationsOf(f.logs, key)).toEqual([old, file]);
    expect([next === first, first.over, mine.open(key)]).toEqual([
      false,
      true,
      next,
    ]);
    await next.ready;
    // The lease passed on: the one ended before the other took it.
    expect(first.stopped).toBe(true);
    expect([alive(pid), f.pid(key) === pid]).toEqual([false, false]);
    expect(String(next.owned.from) >= String(first.owned.to)).toBe(true);
    expect(await f.hub().open(key).ready.catch(String)).toContain(
      `is owned by another Pi session (pid ${f.pid(key)}`,
    );
    // The old chat is as it was left, and the new one has nothing of it:
    // no research begins again, and the plan that waits is asked in it.
    const left = fs.readFileSync(old, "utf8");
    expect(left).toContain("call obj_research");
    await vi.waitFor(() => expect(next.asked).toEqual([question]), wait);
    const begun = await chat(next);
    expect(begun).not.toContain("obj_research");
    expect(begun).toContain(question.id);
    expect(next.busy).toBe(false);
    expect(next.reply).toBeUndefined();
    // There the user's word approves it, with it before them.
    await next.fromUser(
      call(["obj_start", { objective: key }]),
      undefined,
      question.id,
    );
    await vi.waitFor(
      () => expect(loadPlan(f.repo, key)?.proposal).toBe(2),
      wait,
    );
    await vi.waitFor(
      () => expect(f.journal(key)).toContain("executor-started"),
      wait,
    );
    await next.stop();
    // Opened again, it goes on in the new one, and makes no third.
    const again = mine.open(key);
    await again.ready;
    expect(await chat(again)).toContain(question.id);
    expect(conversationsOf(f.logs, key)).toEqual([old, file]);
    expect(fs.readFileSync(old, "utf8")).toBe(left);
    await again.stop();
  });

  it("begins no objective in an empty conversation that its records say was researched", async () => {
    const key = await f.objective("Researched thing");
    saveResearch(f.repo, key, { status: "failed", commit: BASE, detail: "x" });
    const mine = f.hub();
    mine.host.created(f.repo, key);
    const session = mine.open(key);
    await session.ready;
    await session.fromUser("Hello");
    await vi.waitFor(() => expect(session.reply?.says).toBe("ok"), wait);
    const { entries } = await session.entries();
    expect(JSON.stringify(entries)).not.toContain("call obj_research");
    await session.stop();
  });

  it("is refused for what no session could run in", async () => {
    const lost = await f.objective("Lost thing");
    fs.renameSync(
      path.join(f.repo.root, "orca-lost-thing"),
      path.join(f.repo.root, "elsewhere"),
    );
    const refused = hub.open(lost);
    await expect(refused.ready).rejects.toThrow(
      "is missing: /obj open lost-thing",
    );
    await refused.ended;
    // Nor for one this very process has loaded.
    const loaded = await f.objective("Loaded thing");
    let needed = true;
    const owner = new ObjectiveOwner(
      () => needed,
      () => [],
      () => ({ cwd: "/" }),
    );
    owner.claim(f.repo, loaded);
    await expect(hub.open(loaded).ready).rejects.toThrow(
      "is this conversation's own",
    );
    needed = false;
    owner.settle();
    const freed = hub.open(loaded);
    await freed.ready;
    await freed.stop();
    // One that never ran stops at once, and before it started as well.
    const early = hub.open(await f.objective("Early thing"));
    await early.stop();
    expect(early.state).toEqual({
      name: "exited",
      reason: "Stopped before it started",
    });
  });
});
