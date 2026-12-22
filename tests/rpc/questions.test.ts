import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
}, 60000);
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
  "obj_ask",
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
const specify = async () => {
  await turn([
    "obj_update",
    {
      objective: key,
      write: {
        outcome: "Deliver two independent files",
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

describe("a question over RPC", { timeout: 60000 }, () => {
  it("pairs each of several open at once with its own request and answer", async () => {
    const over = turn(
      ask("Which size?", "Small", "Large"),
      ask("Which color?", "Red", "Blue"),
    );
    // The calls run side by side, so either may ask first.
    const both = await pi.questions(2);
    const about = (text: string) =>
      both.find((q) => q.question?.message?.startsWith(text)) as Asked;
    const [size, color] = [about("Which size?"), about("Which color?")];
    expect(size).toMatchObject({
      method: "select",
      question: {
        kind: "ask",
        objective: key,
        title: "Orca asks",
        message: expect.stringMatching(/^Which size\?\n[\s\S]*about Large$/),
        choices: [
          { label: "1. Small" },
          { label: "2. Large" },
          { label: "Other…", description: "answer in your own words" },
        ],
        default: "1. Small",
      },
    });
    // The record right after each announcement is the request it is about.
    for (const { request } of [size, color]) {
      const at = pi.records.findIndex((r) => r.id === request);
      expect(pi.records[at - 1].statusKey).toBe(QUESTION_STATUS);
      expect(pi.records[at + 1]).toMatchObject({ statusKey: QUESTION_STATUS });
      expect(pi.records[at + 1]).not.toHaveProperty("statusText");
    }
    pi.answer(color.request, { value: "2. Blue" });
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
    expect(before.at(-1)).not.toContain('"chosen"');
    pi.answer(size.request, { value: "1. Small" });
    expect(await results()).toEqual(before);
    expect(pi.events).toHaveLength(2);
    expect(pi.errors()).toEqual([]);
  });

  it("puts a plan up with its document, starting on Later, and keeps the document", async () => {
    await specify();
    const planned = pi.prompt("/obj plan");
    const [approval] = await pi.questions(1);
    const { question } = approval;
    expect(question).toMatchObject({
      kind: "approval",
      objective: key,
      title: "How should Orca proceed?",
      document: { title: "Plan for Two files" },
      choices: [
        { label: "Approve and build" },
        { label: "Save plan" },
        { label: "Request changes" },
        { label: "Later" },
      ],
      default: "Later",
    });
    const text = question?.document?.text ?? "";
    expect(text).toContain("Create a");
    expect(question?.message).not.toBe(text);
    // What a client that reads only Pi's own request sees.
    const native = pi.records.find((r) => r.id === approval.request);
    expect(native).toMatchObject({
      title: `How should Orca proceed?\n\n${text}`,
      options: ["Later", "Approve and build", "Save plan", "Request changes"],
    });
    pi.answer(approval.request, { value: "Save plan" });
    await planned;
    const documents = (await pi.entries()).filter(
      (entry) => entry.customType === "orca:document",
    );
    expect(documents).toHaveLength(1);
    expect(documents[0].data).toMatchObject({
      title: "Plan for Two files",
      details: text,
      source: "objective",
    });
    expect(pi.records).toContainEqual(
      expect.objectContaining({ type: "entry_appended" }),
    );
    expect(await pi.entries()).toContainEqual(
      expect.objectContaining({
        customType: "obj:notice",
        data: expect.objectContaining({
          text: expect.stringContaining("Plan 1 installed"),
        }),
      }),
    );
  });

  it("withdraws what is open when the session is replaced, and when it ends", async () => {
    await move();
    void pi.prompt("/obj archive two-files").catch(() => {});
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

    void pi.prompt("/obj archive two-files").catch(() => {});
    const [, again] = await pi.questions(2);
    expect(await pi.stop()).toBe(0);
    expect(pi.withdrawn().at(-1)).toEqual({
      type: "withdrawn",
      id: again.question?.id,
      reason: "session-ended",
    });
    // The answer that came late archived nothing.
    expect(fs.existsSync(path.join(repo.root, "orca-two-files"))).toBe(true);
  });

  it("ends a command whose approval went with its session without an error", async () => {
    await specify();
    void pi.prompt("/obj plan").catch(() => {});
    const [approval] = await pi.questions(1);
    await pi.request({ type: "new_session" });
    expect(pi.withdrawn()).toEqual([
      {
        type: "withdrawn",
        id: approval.question?.id,
        reason: "session-ended",
      },
    ]);
    await pi.prompt("/obj help");
    expect(pi.errors()).toEqual([]);
    // Nobody declined it, and nobody is told so.
    expect(pi.said().join("\n")).not.toContain("declined");
    const journal = fs.readFileSync(
      path.join(repo.root, ".orca/pi/objectives", key, "journal.jsonl"),
      "utf8",
    );
    expect(journal).toContain("proposal-reviewed");
    expect(journal).not.toContain("proposal-feedback");
  });

  it("asks nothing for a session that is ending, nor in the one that takes its place", async () => {
    void pi.prompt("/obj draft").catch(() => {});
    await pi.until(() =>
      pi.said().includes("Drafting spec edits…") ? true : undefined,
    );
    await pi.request({ type: "new_session" });
    await pi.prompt("/obj open two-files");
    expect(pi.events).toEqual([]);
    expect(pi.errors()).toEqual([]);
    // The new session's own questions still come.
    const over = turn(ask("Which size?", "Small", "Large"));
    const [size] = await pi.questions(1);
    pi.answer(size.request, { value: "1. Small" });
    await over;
  });

  it("lets /discuss off release a /discuss that waits on a detached call's question", async () => {
    await specify();
    await turn(["detach", { tool: "obj_plan", args: { objective: key } }]);
    const [approval] = await pi.questions(1);
    const entering = pi.prompt("/discuss");
    await pi.until(() =>
      pi.said().includes("Stopping the work in progress…") ? true : undefined,
    );
    expect(pi.withdrawn()).toEqual([]);
    await pi.prompt("/discuss off");
    await entering;
    expect(pi.withdrawn()).toEqual([
      { type: "withdrawn", id: approval.question?.id, reason: "aborted" },
    ]);
    expect(pi.said()).not.toContainEqual(
      expect.stringMatching(/^Discussing: /),
    );
    // The mode was not entered, and can be.
    await pi.prompt("/discuss");
    expect(pi.said().at(-1)).toMatch(/^Discussing: /);
  });

  it("answers a command that needs the terminal with one line", async () => {
    await move();
    for (const [line, reply] of [
      ["/obj", "/obj open <slug>, one of two-files."],
      ["/obj open", "/obj open <slug>, one of two-files."],
      ["/orca config", "/orca config <stage>|all|default"],
      ["/worktree", "/worktree switch <name>"],
      ["/worktree init", "main session"],
    ]) {
      const before = pi.said().length;
      await pi.prompt(line as string);
      const said = pi.said().slice(before);
      expect(said, line).toEqual([expect.stringContaining(reply as string)]);
      expect(said[0]).not.toContain("\n");
    }
    const archiving = pi.prompt("/obj archive two-files");
    const [question] = await pi.questions(1);
    pi.answer(question.request, { confirmed: true });
    await archiving;
    await pi.prompt("/obj archive --undo");
    expect(pi.said().at(-1)).toBe(
      "Name the one to restore: /obj archive --undo <slug>, one of two-files.",
    );
    expect(pi.errors()).toEqual([]);
  });
});
