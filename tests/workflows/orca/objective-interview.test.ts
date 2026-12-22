import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import {
  intentDigest,
  VERIFY_RULED,
} from "../../../src/workflows/orca/objective.ts";
import {
  askFork,
  FORK_TITLE,
  interviewBrief,
  interviewInstructions,
  interviewMessage,
  OTHER,
} from "../../../src/workflows/orca/objective-interview.ts";
import {
  archiveObjective,
  createObjective,
  executorLock,
  installPlan,
  saveDecision,
  saveProposal,
  settleFinalAcceptance,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";
import { BASE, draft, phase, SHA } from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const KEY = "20261106-120000-two-files";
function created(): Repository {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-interview-")),
  );
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = {
    commonDir: path.join(root, ".bare"),
    root,
    storage: path.join(root, ".orca", "pi"),
  };
  createObjective(repo, {
    slug: "two-files",
    title: "Two files",
    idea: "Two files, please",
    base: { ref: "main", commit: BASE },
    worktree: path.join(root, "orca-two-files"),
    now: new Date("2026-11-06T12:00:00Z"),
  });
  return repo;
}
/** A spec worth interviewing: an outcome, a requirement, a design point. */
function drafted(repo: Repository) {
  updateObjective(repo, KEY, {
    outcome: "Two files exist",
    requirements: [{ id: "R1", text: "a.txt exists" }],
    design: [{ id: "G1", title: "Own name", text: "Each file names itself" }],
  });
}
/** A two-phase plan installed over the draft, the first phase citing G1. */
function planned(repo: Repository) {
  drafted(repo);
  saveProposal(repo, KEY, {
    ...draft([
      phase(1, { design: ["G1"] }),
      phase(2, { dependencies: ["P1"], requirements: ["R1"] }),
    ]),
    constraints: [],
    direction: [],
  });
  installPlan(repo, KEY, 1);
}

describe("the spec interview", () => {
  it("starts from the spec as it stands, the idea, the open decisions and the phases still to build", () => {
    const repo = created();
    planned(repo);
    saveDecision(repo, KEY, {
      question: "Which line ending?",
      state: "open",
      source: "discussion",
      options: ["LF", "CRLF"],
    });
    saveDecision(repo, KEY, {
      question: "Tabs?",
      state: "decided",
      source: "discussion",
      options: [],
      decision: "No",
      why: "The repository uses spaces",
    });
    // A ruling on a failed final acceptance is about a delivery, not the
    // spec: the interview is not handed it.
    saveDecision(repo, KEY, {
      question: "Accept without R1?",
      state: "decided",
      source: "final acceptance after P2",
      options: [],
      decision: "Accept",
      why: VERIFY_RULED,
    });
    saveDecision(repo, KEY, {
      question: "Windows?",
      state: "deferred",
      source: "discussion",
      options: [],
      why: "Later",
    });
    updatePhase(repo, KEY, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    updatePhase(repo, KEY, "P1", { state: "done", commit: SHA });
    const brief = interviewBrief(repo, KEY);
    expect(brief).toMatchObject({
      objective: KEY,
      section: "all",
      idea: "Two files, please",
      // Where its code is read, wherever the session stands.
      worktree: path.join(repo.root, "orca-two-files"),
      branch: "feature/two-files",
      spec: {
        outcome: "Two files exist",
        requirements: [{ id: "R1", text: "a.txt exists" }],
        nonGoals: [],
        constraints: [],
        design: [
          { id: "G1", title: "Own name", text: "Each file names itself" },
        ],
      },
      open: [{ id: "D1", question: "Which line ending?" }],
      // What the spec must agree with, and what is never asked again.
      settled: [
        {
          id: "D2",
          state: "decided",
          question: "Tabs?",
          decision: "No",
          why: "The repository uses spaces",
        },
        {
          id: "D4",
          state: "deferred",
          question: "Windows?",
          why: "Later",
        },
      ],
      verified: false,
    });
    // Only what a change could still disturb: the done phase is not listed.
    expect(brief.phases.map((p) => [p.id, p.state])).toEqual([
      ["P2", "pending"],
    ]);
    // One section, or one design point.
    expect(interviewBrief(repo, KEY, "non-goals").section).toBe("non-goals");
    expect(interviewBrief(repo, KEY, "G1").section).toBe("G1");
    const message = interviewMessage(brief);
    expect(message.startsWith(interviewInstructions())).toBe(true);
    expect(JSON.parse(message.split("## Interview data\n\n")[1])).toEqual(
      brief,
    );
  });

  it("says when the final acceptance covered the spec it is about to change", () => {
    const repo = created();
    drafted(repo);
    saveProposal(repo, KEY, {
      ...draft([phase(1)]),
      constraints: [],
      direction: [],
    });
    installPlan(repo, KEY, 1);
    updatePhase(repo, KEY, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    updatePhase(repo, KEY, "P1", { state: "done", commit: SHA });
    expect(interviewBrief(repo, KEY).verified).toBe(false);
    const { objective, decisions } = {
      objective: updateObjective(repo, KEY, {}),
      decisions: [],
    };
    settleFinalAcceptance(
      repo,
      KEY,
      SHA,
      true,
      intentDigest(objective, decisions),
    );
    expect(interviewBrief(repo, KEY)).toMatchObject({
      verified: true,
      phases: [],
    });
  });

  it("is refused while a phase is being built, before an outcome is written, for an unknown section and once archived", () => {
    const repo = created();
    expect(() => interviewBrief(repo, KEY)).toThrow(
      "There is no draft to interview: the outcome is not written yet",
    );
    planned(repo);
    expect(() => interviewBrief(repo, KEY, "direction")).toThrow(
      "Unknown section direction: one of outcome, requirements, non-goals, constraints, design, decisions, or a design point (G1)",
    );
    expect(() => interviewBrief(repo, KEY, "G9")).toThrow("Unknown section G9");
    updatePhase(repo, KEY, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    expect(() => interviewBrief(repo, KEY)).toThrow(
      "P1 is being built against the spec; interview once it is done or blocked",
    );
    // Blocked, it waits on a decision: exactly what an interview settles.
    saveDecision(repo, KEY, {
      question: "Which?",
      state: "open",
      source: "P1",
      options: [],
    });
    updatePhase(repo, KEY, "P1", { state: "blocked", blockedOn: "D1" });
    expect(interviewBrief(repo, KEY).phases.map((p) => p.state)).toEqual([
      "blocked",
      "pending",
    ]);
    // A loop holding the objective judges the spec as it stood, with no
    // phase active: final acceptance.
    const loop = acquireOwnership(executorLock(repo, KEY));
    expect(() => interviewBrief(repo, KEY)).toThrow(
      "A loop is running against the spec; interview once it has stopped",
    );
    loop.release();
    expect(interviewBrief(repo, KEY).objective).toBe(KEY);
    archiveObjective(repo, KEY, {
      outcome: "set-aside",
      at: new Date().toISOString(),
    });
    expect(() => interviewBrief(repo, KEY)).toThrow("is archived");
  });
});

describe("a closed question", () => {
  const options = [
    { label: "LF", description: "what the repository uses" },
    { label: "CRLF" },
  ];
  function ui(select: unknown, input: unknown = async () => "", hasUI = true) {
    return {
      hasUI,
      ui: { select, input },
    } as unknown as ExtensionContext;
  }

  it("offers the options and one to answer in the user's own words, and returns the choice", async () => {
    const select = vi.fn(async () => "1. LF");
    expect(
      await askFork(ui(select), { question: "Which line ending?", options }),
    ).toEqual({ status: "chosen", answer: "LF" });
    // A short title; the question and every option in full under it, where
    // they wrap; numbered choices.
    expect(select).toHaveBeenCalledWith(
      `${FORK_TITLE}\nWhich line ending?\n\n1. LF — what the repository uses\n2. CRLF`,
      ["1. LF", "2. CRLF", OTHER],
      { signal: expect.any(AbortSignal) },
    );
  });

  it("keeps apart two long options that begin alike, and returns the whole label", async () => {
    const prefix = "Retry every request that failed with a transient error, ";
    const long = [
      { label: `${prefix}capped at 30 s` },
      { label: `${prefix}uncapped` },
    ];
    const select = vi.fn(
      async (_title: string, choices: string[]) => choices[1],
    );
    expect(
      await askFork(ui(select), { question: "Which?", options: long }),
    ).toEqual({ status: "chosen", answer: `${prefix}uncapped` });
    const [title, choices] = select.mock.calls[0] as [string, string[]];
    expect(title).toContain(`1. ${prefix}capped at 30 s\n2. ${prefix}uncapped`);
    expect(new Set(choices).size).toBe(3);
    expect(choices.every((choice) => choice.length <= 44)).toBe(true);
  });

  it("takes the user's own words, and reads an empty or dismissed answer as dismissed", async () => {
    const other = vi.fn(async () => OTHER);
    const input = vi.fn(async () => "  Whatever git does  ");
    expect(
      await askFork(ui(other, input), { question: "Which?", options }),
    ).toEqual({ status: "other", answer: "Whatever git does" });
    expect(input).toHaveBeenCalledWith("Which?", "your answer", {
      signal: expect.any(AbortSignal),
    });
    for (const typed of ["   ", undefined])
      expect(
        await askFork(
          ui(other, async () => typed),
          { question: "Which?", options },
        ),
      ).toMatchObject({ status: "dismissed" });
    const dismissed = await askFork(
      ui(async () => undefined),
      { question: "Which?", options },
    );
    expect(dismissed).toMatchObject({ status: "dismissed" });
    expect((dismissed as { message: string }).message).toContain(
      "Do not ask it again as a pick",
    );
  });

  it("refuses without an interactive session, or with options it cannot offer, and asks nothing", async () => {
    const select = vi.fn(async () => "LF");
    await expect(
      askFork(ui(select, undefined, false), { question: "Which?", options }),
    ).rejects.toThrow(
      "No interactive session to ask in: ask the question in prose instead",
    );
    for (const [bad, why] of [
      [[{ label: "LF" }], "two to four options"],
      [Array(5).fill({ label: "x" }), "two to four options"],
      [[{ label: "LF" }, { label: " LF " }], "its own label"],
      [[{ label: "LF" }, { label: "  " }], "its own label"],
      [[{ label: "LF" }, { label: OTHER }], "is offered already"],
    ] as const)
      await expect(
        askFork(ui(select), { question: "Which?", options: [...bad] }),
      ).rejects.toThrow(why);
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      askFork(ui(select), { question: "Which?", options }, aborted.signal),
    ).rejects.toThrow();
    expect(select).not.toHaveBeenCalled();
  });

  it("fails as cancelled, never as dismissed, when the call is aborted while the user is asked", async () => {
    // A cancelled pick closes as a dismissed one does.
    const picking = new AbortController();
    await expect(
      askFork(
        ui(async () => {
          picking.abort();
          return undefined;
        }),
        { question: "Which?", options },
        picking.signal,
      ),
    ).rejects.toThrow(/abort/i);
    // And so does a cancelled input.
    const typing = new AbortController();
    const input = vi.fn(async () => {
      typing.abort();
      return undefined;
    });
    await expect(
      askFork(
        ui(async () => OTHER, input),
        { question: "Which?", options },
        typing.signal,
      ),
    ).rejects.toThrow(/abort/i);
    expect(input).toHaveBeenCalledOnce();
  });
});
