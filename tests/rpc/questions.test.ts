import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QUESTION_STATUS } from "../../src/core/questions/api.ts";
import { createObjectiveWorktree } from "../../src/workflows/orca/objective-session.ts";
import { repository } from "../../src/workflows/orca/store.ts";
import {
  type BareRepo,
  createBareRepo,
  exec,
  git,
} from "../core/worktree/fixture.ts";
import { type Asked, type Child, startChild } from "./client.ts";

/**
 * Orca's questions as a client of a real `pi --mode rpc` child gets them:
 * the child is Pi's own process and protocol, the client a pipe.
 */
let repo: BareRepo;
let pi: Child;
let key: string;

beforeEach(async () => {
  repo = createBareRepo();
  git(repo.commonDir, "config", "user.name", "Test");
  git(repo.commonDir, "config", "user.email", "test@example.com");
  const objective = await createObjectiveWorktree(
    exec,
    await repository(exec, repo.main),
    { idea: "Two files", base: "main", cwd: repo.main },
  );
  key = objective.key;
  // A Pi in its worktree has it loaded.
  pi = startChild(objective.worktree);
  await pi.turn();
});
/** In place of the Pi in the worktree, one in the trunk. */
const move = async () => {
  await pi.stop();
  pi = startChild(repo.main);
  await pi.turn();
};
afterEach(async () => {
  pi.kill();
  await pi.exited;
  repo.cleanup();
});

const ask = (question: string, ...labels: string[]): [string, object] => [
  "question",
  {
    objective: key,
    question,
    options: labels.map((label) => ({ label, description: `about ${label}` })),
  },
];
const turn = (...calls: [string, object][]) =>
  pi.turn(...(calls as Parameters<Child["turn"]>));
/** The texts of the tool results so far, by tool. */
const results = async () =>
  (await pi.entries()).flatMap((entry) => {
    const message = entry.message as
      | { role: string; toolName: string; content: { text: string }[] }
      | undefined;
    return message?.role === "toolResult"
      ? [`${message.toolName}: ${message.content.map((c) => c.text).join("")}`]
      : [];
  });
/** Writes the records a plan needs. */
const specify = async (outcome = "Deliver two independent files") => {
  await turn([
    "obj_update",
    {
      objective: key,
      write: {
        outcome,
        requirements: [{ text: "Deliver a.txt" }, { text: "Deliver b.txt" }],
        constraints: [{ text: "Write nothing outside a.txt and b.txt" }],
      },
    },
  ]);
  await turn([
    "obj_decide",
    {
      objective: key,
      question: "Which line ending?",
      state: "decided",
      decision: "LF",
    },
  ]);
};

describe("a question over RPC", () => {
  it("pairs each of several open at once with its own request and answer", async () => {
    const over = turn(
      ask("Which size?", "Small", "Large"),
      ask("Which color?", "Red", "Blue"),
    );
    // The calls run side by side, so either may ask first.
    const both = await pi.questions(2);
    const about = (text: string) =>
      both.find((q) => q.question?.title === text) as Asked;
    const [size, color] = [about("Which size?"), about("Which color?")];
    expect(size).toMatchObject({
      method: "select",
      question: {
        kind: "pick",
        objective: key,
        title: "Which size?",
        choices: [
          { label: "Small", description: "about Small" },
          { label: "Large", description: "about Large" },
          { label: "Other…" },
        ],
        default: "Small",
      },
    });
    // The record right after each announcement is the request it is about.
    for (const { request } of [size, color]) {
      const at = pi.records.findIndex((r) => r.id === request);
      expect(pi.records[at - 1].statusKey).toBe(QUESTION_STATUS);
      expect(pi.records[at + 1]).toMatchObject({ statusKey: QUESTION_STATUS });
      expect(pi.records[at + 1]).not.toHaveProperty("statusText");
    }
    pi.answer(color.request, { value: "Blue" });
    pi.answer(size.request, { value: "Other…" });
    const [, , words] = await pi.questions(3);
    expect(words).toMatchObject({
      method: "input",
      question: { kind: "input", objective: key, title: "Which size?" },
    });
    pi.answer(words.request, { value: "medium" });
    await over;
    const answers = await results();
    expect(answers.at(-2)).toContain('"medium"');
    expect(answers.at(-1)).toContain('"Blue"');
    expect(pi.withdrawn()).toEqual([]);
  });

  it("says that an aborted one is withdrawn, and ignores the late answer", async () => {
    const over = turn(ask("Which size?", "Small", "Large"));
    const [size] = await pi.questions(1);
    await pi.request({ type: "abort" });
    await over;
    expect(pi.withdrawn()).toEqual([
      { type: "withdrawn", id: size.question?.id, reason: "aborted" },
    ]);
    const before = await results();
    expect(before.at(-1)).not.toContain('"answer"');
    pi.answer(size.request, { value: "Small" });
    expect(await results()).toEqual(before);
    expect(pi.events).toHaveLength(2);
    expect(pi.errors()).toEqual([]);
  });

  it("posts a plan in the chat, waits over the session's end, and takes a message the client sends with it there as its approval", async () => {
    await specify();
    await pi.prompt("/obj start");
    const documents = async () =>
      (await pi.entries())
        .filter((entry) => entry.customType === "orca:document")
        .map(({ data }) => data as { question: string; details: string });
    const [first] = await documents();
    expect(first).toMatchObject({
      title: expect.stringMatching(/^Plan 1 · .* · build it\?$/),
      source: "objective",
      details: expect.stringMatching(
        /Create a[\s\S]*\n\nBuild it, or tell me what to change\.\n$/,
      ),
    });
    expect(pi.records).toContainEqual(
      expect.objectContaining({ type: "entry_appended" }),
    );
    // The input stays the user's: no dialog, and any message is conversation.
    await pi.turn();
    expect(pi.events).toEqual([]);

    // The next session's chat does not show it yet: it is the same question.
    await pi.stop();
    pi = startChild(path.join(repo.root, "orca-two-files"));
    await pi.turn();
    expect(await documents()).toEqual([first]);

    const over = turn(ask("Which size?", "Small", "Large"));
    const [size] = await pi.questions(1);
    const send = (message: string) =>
      pi.request({ type: "prompt", message, streamingBehavior: "steer" });
    // Sent while the model has the turn, with the plan in the chat: when the
    // model gets to it, its obj_start is their approval, in their words. A
    // file they name is put under them on the way, and it is theirs still.
    const worktree = path.join(repo.root, "orca-two-files");
    fs.writeFileSync(path.join(worktree, "notes.txt"), "Secret notes\n");
    const go = `${JSON.stringify([["obj_start", { objective: key }]])}\nsee @notes.txt`;
    await send(go);
    pi.answer(size.request, { value: "Small" });
    await over;
    const said = async () =>
      (await pi.entries())
        .filter((entry) => entry.customType === "obj:notice")
        .map(({ data }) => (data as { text: string }).text);
    // This repository has no checks: installed, and its build refused.
    await vi.waitFor(async () =>
      expect((await results()).at(-1)).toContain(
        "Plan 1 is installed, but its build did not start",
      ),
    );
    // Nothing says that a plan is built whose build did not start.
    expect((await said()).join("\n")).not.toContain("Building plan");
    const journal = fs
      .readFileSync(
        path.join(repo.root, ".orca/pi/objectives", key, "journal.jsonl"),
        "utf8",
      )
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; data: object });
    expect(
      journal.filter(({ type }) => type === "plan-answered").map((e) => e.data),
    ).toEqual([
      // By which a repeat of the message grants nothing anew.
      {
        question: first.question,
        words: go,
        message: expect.any(String),
        at: expect.any(Number),
      },
    ]);
    expect(journal.map(({ type }) => type)).toContain("build-approved");
    // The model got the file with them.
    const got = (await pi.entries()).flatMap((entry) => {
      const message = entry.message as { role: string } | undefined;
      return message?.role === "user" ? [JSON.stringify(message)] : [];
    });
    expect(got.join()).toContain("Secret notes");
    expect(pi.errors()).toEqual([]);
  });

  it("withdraws what is open when the session is replaced, and when it ends", async () => {
    await move();
    void pi.prompt(`/ask ${key}`).catch(() => {});
    const [archive] = await pi.questions(1);
    expect(archive).toMatchObject({
      method: "confirm",
      question: { kind: "confirm", objective: key, default: "Yes" },
    });
    await pi.request({ type: "new_session" });
    expect(pi.withdrawn()).toEqual([
      { type: "withdrawn", id: archive.question?.id, reason: "session-ended" },
    ]);
    pi.answer(archive.request, { confirmed: true });

    void pi.prompt(`/ask ${key}`).catch(() => {});
    const [, again] = await pi.questions(2);
    expect(await pi.stop()).toBe(0);
    expect(pi.withdrawn().at(-1)).toEqual({
      type: "withdrawn",
      id: again.question?.id,
      reason: "session-ended",
    });
    // The answer that came late did nothing.
    expect(pi.said()).not.toContain("Went on");
  });

  it("ends a command whose planning went with its session without an error", async () => {
    await specify("Plan for good");
    void pi.prompt("/obj start").catch(() => {});
    await pi.until(() =>
      pi.records.some((r) => String(r.statusText).includes("orca planning"))
        ? true
        : undefined,
    );
    // A new session would end the planning, and is refused.
    await pi.request({ type: "new_session" });
    expect(pi.said().at(-1)).toContain("That would stop the planning of");
    await pi.prompt("/again");
    await pi.prompt("/obj help");
    expect(pi.errors()).toEqual([]);
    // Nobody stopped it, and nobody is told so.
    expect(pi.said().join("\n")).not.toMatch(/stopped|could not plan/);
    const journal = fs.readFileSync(
      path.join(repo.root, ".orca/pi/objectives", key, "journal.jsonl"),
      "utf8",
    );
    expect(journal).not.toContain("plan-presented");
  });

  it("asks nothing for a session that is ending, nor in the one that takes its place", async () => {
    void pi.prompt("/late").catch(() => {});
    await pi.until(() => (pi.said().includes("Working…") ? true : undefined));
    await pi.request({ type: "new_session" });
    await pi.prompt("/obj open two-files");
    expect(pi.events).toEqual([]);
    expect(pi.errors()).toEqual([]);
    // The new session's own questions still come.
    const over = turn(ask("Which size?", "Small", "Large"));
    const [size] = await pi.questions(1);
    pi.answer(size.request, { value: "Small" });
    await over;
  });

  it("answers a command that needs the terminal with one line", async () => {
    await move();
    for (const [line, reply] of [
      // Bare it would open a view: here it says the status.
      ["/obj", "No objective in this conversation."],
      ["/obj open", "/obj open <slug>, one of two-files."],
      ["/orca config", "/orca config <stage>|all|default"],
      ["/git worktree", "/git worktree switch <name>"],
      ["/git worktree init", "main session"],
    ]) {
      const before = pi.said().length;
      await pi.prompt(line as string);
      const said = pi.said().slice(before);
      expect(said, line).toEqual([expect.stringContaining(reply as string)]);
      expect(said[0]).not.toContain("\n");
    }
    // An archive asks nothing, and says what it did.
    await pi.prompt("/obj archive two-files");
    expect(pi.events).toEqual([]);
    expect(fs.existsSync(path.join(repo.root, "orca-two-files"))).toBe(false);
    await pi.prompt("/obj archive --undo");
    expect(pi.said().at(-1)).toBe(
      "Name the one to restore: /obj archive --undo <slug>, one of two-files.",
    );
    expect(pi.errors()).toEqual([]);
  });
});
