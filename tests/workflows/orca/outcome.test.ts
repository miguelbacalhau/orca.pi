import { describe, expect, it } from "vitest";
import {
  type Decision,
  emptyReport,
  holdsNow,
  type InstalledPlan,
  inForce,
  type ObjectiveReport,
  type OpenKind,
  type Verification,
} from "../../../src/workflows/orca/objective.ts";
import {
  type BuildEnd,
  choiceOf,
  decidedCount,
  decidedForYou,
  decidedLine,
  decidedLines,
  decidedNow,
  deliveryLines,
  deliverySays,
  type EndRecords,
  endClosed,
  endMessage,
  endOf,
  endRequest,
  lastBuildOf,
  passedOver,
  unverified,
} from "../../../src/workflows/orca/outcome.ts";
import { decision, installed, phase, SHA } from "./objective-fixture.ts";

type Own = NonNullable<Decision["own"]>;
const own = (
  n: number,
  about?: Own["about"],
  over: Partial<Decision> & { behavior?: boolean } = {},
): Decision => {
  const { behavior = false, ...fields } = over;
  return decision({
    id: `D${n}`,
    source: `P1 round ${n} (dispute)`,
    decision: `Choice ${n}`,
    why: `Reason ${n}`,
    own: {
      by: "default",
      behavior,
      instead: ["The other"],
      ...(about ? { about } : {}),
    },
    ...fields,
  });
};
const ids = (decisions: readonly Decision[]) => decisions.map((d) => d.id);

describe("what was decided for the user", () => {
  it("has what changes behavior first, then what is passed over, then disputes, then the rest, and only counts rounds", () => {
    const decisions = [
      own(1),
      own(2, "round"),
      own(3, "finding"),
      own(4, "aside", { state: "open", decision: undefined }),
      own(5, "check"),
      own(6, "finding", { behavior: true }),
      // The user's own.
      decision({ id: "D7" }),
      // A round that changes what the user gets is no routine.
      own(8, "round", { behavior: true }),
    ];
    const decided = decidedForYou(decisions);
    expect(ids(decided.listed)).toEqual(["D6", "D8", "D4", "D5", "D3", "D1"]);
    expect(ids(decided.routine)).toEqual(["D2"]);
    // One that a later one replaced is told no more.
    const old = own(1, undefined, { behavior: true });
    Object.assign(old.own as Own, { replaced: "D5" });
    expect(ids(decidedForYou([old, own(5, "check")]).listed)).toEqual(["D5"]);
    const chain = [old, own(5, "check"), own(6, "check")];
    Object.assign(chain[1].own as Own, { replaced: "D6" });
    expect(ids(inForce(chain))).toEqual(["D6"]);
    expect(holdsNow(chain, old).id).toBe("D6");
    // One of which nothing came is no change of behavior any more.
    const refused = own(9, "finding", { behavior: true });
    Object.assign(refused.own as Own, { refused: true });
    expect(ids(decidedForYou([refused, own(5, "check")]).listed)).toEqual([
      "D5",
      "D9",
    ]);
    // Those that were told already come below, whatever they are.
    expect(ids(decidedForYou(decisions, ["D6"]).listed).at(-1)).toBe("D6");
  });
  it("counts what is not listed", () => {
    const count = (...decisions: Decision[]) =>
      decidedCount(decidedForYou(decisions));
    expect(count(decision())).toBeUndefined();
    expect(count(own(1, "round"))).toBe("only 1 more round of fixes");
    expect(count(own(1), own(2, "round"), own(3, "round"))).toBe(
      "1, and 2 more rounds of fixes",
    );
    expect(
      decidedLines(decidedForYou([own(1), own(2), own(3)]), 2, 50),
    ).toEqual([
      "Decided for you: 3",
      "  D1 · P1: Choice 1 · Reason 1",
      "  D2 · P1: Choice 2 · Reason 2",
      "  … 1 more in the report",
    ]);
    expect(decidedLines(decidedForYou([decision()]), 2, 50)).toEqual([]);
  });
  it("says each in one line, with the question where the answer alone says too little", () => {
    expect(decidedLine(own(1, "finding", { behavior: true }))).toBe(
      "D1 · P1 · changes behavior: Choice 1 · Reason 1",
    );
    expect(
      decidedLine(own(2, "aside", { state: "open", decision: undefined })),
    ).toBe("D2 · P1: Set aside · Reason 2");
    expect(
      decidedLine(
        own(3, undefined, { options: [], question: "Tabs\nor spaces?" }),
      ),
    ).toBe("D3 · P1: Tabs or spaces? → Choice 3 · Reason 3");
    expect(
      decidedLine(
        own(4, "check", {
          source: "final acceptance after P2",
          question: "Final acceptance after P2 failed: lint",
        }),
      ),
    ).toBe("D4: Final acceptance after P2 failed: lint → Choice 4 · Reason 4");
    expect(
      decidedLine(own(5, "finding", { decision: "x".repeat(99) }), 10),
    ).toBe("D5 · P1: xxxxxxxxx… · Reason 5");
  });
});

describe("a choice for the report", () => {
  it("is whole, however long", () => {
    const [question, made] = ["q".repeat(500), "a".repeat(900)];
    const answer = own(1, undefined, { options: [], question, decision: made });
    expect(choiceOf(answer)).toBe(`${question} → ${made}`);
    expect(decidedLine(answer).length).toBeLessThan(700);
    // Whole, what was asked too, for a row that is opened.
    const whole = decidedLine(answer, Number.POSITIVE_INFINITY);
    expect(whole).toContain(answer.question);
    expect(whole).toContain(answer.decision as string);
  });
});

describe("the last build in the journal", () => {
  const started = { type: "executor-started", data: {} } as const;
  const decided = (id: string) =>
    ({ type: "decision", data: { id, state: "decided" } }) as const;
  const ended = { says: "Finished", level: "success" } as const;
  const stopped = {
    type: "executor-stopped",
    data: { ended, told: true },
  } as const;
  it("has how it ended, and what an earlier one told", () => {
    expect(lastBuildOf([])).toEqual({ earlier: [] });
    const first = [decided("D1"), started, decided("D2"), stopped];
    expect(lastBuildOf(first)).toEqual({ ended, earlier: [] });
    const second = [...first, started, decided("D3")];
    // It runs, so the last word of the one before it is no word on it.
    expect(lastBuildOf(second)).toEqual({ earlier: ["D1", "D2"] });
    // The next one tells what one that was cut off did not.
    expect(lastBuildOf([...second, started, stopped]).earlier).toEqual([
      "D1",
      "D2",
    ]);
  });
  it("leaves what a build could not tell to the next one", () => {
    // Its session ended, so the chat never got its last message.
    const untold = { type: "executor-stopped", data: { ended } } as const;
    const first = [started, decided("D1"), stopped];
    const second = [...first, started, decided("D2"), untold];
    expect(lastBuildOf([...second, started, stopped]).earlier).toEqual(["D1"]);
  });
  it("reads one that was journaled before builds said it", () => {
    expect(
      lastBuildOf([started, { type: "executor-stopped", data: {} }]),
    ).toEqual({ earlier: [] });
  });
});

const done = (n: number) => phase(n, { state: "done", commit: SHA });
const aside = (n: number) => phase(n, { state: "blocked", blockedOn: "D4" });
type Line = ObjectiveReport["phases"][number];
const line = (over: Partial<Line> = {}): Line => ({
  id: "P1",
  executor: { kind: "loop" },
  commit: SHA,
  decisions: [],
  rounds: 1,
  repairs: 0,
  declines: [],
  unresolved: [],
  checks: [],
  ...over,
});
const passed: Verification = {
  pending: false,
  last: { commit: SHA, passed: true },
} as Verification;
const failed = {
  ...passed,
  last: { commit: SHA, passed: false },
} as Verification;
const pending = { pending: true } as Verification;
const lowered = {
  state: "unverified" as const,
  phase: "P1",
  commit: SHA,
  why: "final acceptance failed: lint",
};
const records = (
  phases: InstalledPlan["phases"],
  verification: Verification,
  report: Partial<ObjectiveReport> = {},
  decisions: Decision[] = [],
  earlier: string[] = [],
): EndRecords => ({
  plan: installed(phases),
  verification,
  report: { ...emptyReport(), ...report },
  decisions,
  lastBuild: { earlier },
});
const judged = {
  deliverable: { ...lowered, restorable: true as const },
  final: {
    commit: SHA,
    open: [
      "R2 unmet: no b.txt",
      "Check lint is red",
      "Check ui is red: the machine has no display",
      "G1 was not judged",
      "R1, C1: both cannot be",
      "C2: the message has no footer",
    ],
    kinds: [
      ...["defect", "check", "unchecked", "unchecked", "conflict", "history"],
    ] as OpenKind[],
    left: ["P1, a.txt:1: It loses a line (still there: it does)"],
    notes: ["D1 and D2 say two things"],
    minor: [],
  },
};

/** An end for `cause` that settled what `now` says is settled. */
const ends = (
  now: EndRecords,
  cause: BuildEnd["cause"],
  at?: string,
): BuildEnd => ({ cause, at, settled: !now.verification.pending });

const finding = (n: number, over: Partial<Line["unresolved"][number]> = {}) =>
  ({
    id: `F${n}`,
    severity: "high",
    location: `a.txt:${n}`,
    rationale: "It loses a line",
    evidence: "a.txt has two",
    disposition: "open",
    ...over,
  }) as Line["unresolved"][number];

describe("how a build ended", () => {
  it("counts no red check of a phase that was dropped, and says of what else it left that it was", () => {
    const red = line({
      id: "P2",
      checks: [{ id: "lint", passed: false }],
      unresolved: [finding(1)],
    });
    const report = { deliverable: lowered, phases: [line(), red] };
    const groups = (second: InstalledPlan["phases"][number]) =>
      unverified(records([done(1), second], pending, report)).groups;
    const title = "Left open when a phase was committed";
    expect(groups(done(2))).toEqual([
      { title: "Red checks", lines: ["Check lint is red in P2"] },
      { title, lines: ["P2, a.txt:1: It loses a line"] },
    ]);
    expect(groups({ ...done(2), dropped: "D5" })).toEqual([
      { title, lines: ["P2, a.txt:1: It loses a line (P2 was dropped since)"] },
    ]);
  });
  it("goes by the last acceptance as long as nothing changed since, whatever build was stopped after it", () => {
    const red = line({ checks: [{ id: "lint", passed: false }] });
    const report = { ...judged, phases: [red] };
    const count = (phases: InstalledPlan["phases"], verification = failed) =>
      unverified(records(phases, verification, report)).says;
    expect(count([done(1)])).toMatch(/^not verified: 1 defect, /);
    // As it failed and added a fix phase that has not run.
    const failure = { commit: SHA, failure: "R2 unmet", evidence: "x" };
    const added = { pending: false, failure };
    expect(count([done(1), phase(2)], added)).toMatch(/: 1 defect, /);
    // Also where no phase had lowered the delivery before.
    const clean = { ...report, deliverable: { state: "verified" as const } };
    const waits = records([done(1), phase(2)], added, clean);
    const until = { cause: "until", at: "P1", settled: false } as const;
    expect(endOf(waits, until).says).toMatch(
      /^Finished P1, as asked, not verified: 1 defect, /,
    );
    expect(deliverySays(waits)).toBe("failed");
    expect(deliveryLines(waits)[0]).toBe(
      "Wrong in the product: R2 unmet: no b.txt",
    );
    // It judged the spec as it is, whatever one before it had judged.
    const changed = { ...added, changed: true as const };
    expect(count([done(1), phase(2)], changed)).toMatch(/: 1 defect, /);
    for (const now of [
      count([done(1), phase(2)], { ...added, moved: true }),
      count([done(1), phase(2)]),
      count([done(1)], { ...failed, pending: true }),
    ])
      expect(now).toBe("not verified: 1 red check");
  });
  it("hands on what phases were committed with, by ids of its own, or else why it is unverified", () => {
    const long = finding(1, { id: "x".repeat(101) });
    const over = (phases: Line[], deliverable: object = lowered) =>
      passedOver({
        report: { ...emptyReport(), deliverable, phases } as never,
      });
    const red = { checks: [{ id: "lint", passed: false }] };
    expect(over([line({ unresolved: [long, finding(2)] })])).toEqual([
      { id: "P1-1", about: "P1", what: "a.txt:1: It loses a line" },
      { id: "P1-2", about: "P1", what: "a.txt:2: It loses a line" },
    ]);
    // A check that was red runs again in whatever passes.
    expect(over([line(red)])).toEqual([]);
    expect(over([line()])).toEqual([
      { id: "P1", about: "P1", what: "final acceptance failed: lint" },
    ]);
    const unresolved = [finding(1)];
    expect(over([line({ unresolved })], judged.deliverable)).toEqual([]);
    expect(over([line({ unresolved, commit: undefined })])).toHaveLength(1);
  });
  it.each<[string, EndRecords, BuildEnd["cause"], string?]>([
    ["Finished", records([done(1)], passed), "completed", "P1"],
    [
      "Finished, not verified: 1 defect, 1 red check, 2 things not checked, 1 contradiction, 1 thing that no new commit can put right and 1 finding left open, 1 note",
      records([done(1)], failed, judged),
      "unverified",
      "P1",
    ],
    // One of an earlier version does not say of what kind each is.
    [
      "Finished, not verified: 1 thing open",
      records([done(1)], failed, {
        ...judged,
        final: {
          commit: SHA,
          open: ["lint"],
          checks: ["lint"],
          entries: [],
          minor: [],
        },
      }),
      "unverified",
    ],
    [
      "Finished, not verified: 2 findings left open",
      records([done(1)], passed, {
        deliverable: lowered,
        phases: [
          line({
            unresolved: [
              // Accepting one that blocks settles nothing; one that is for
              // another phase never blocked.
              finding(1, { disposition: "accepted" }),
              finding(4, { severity: "critical", disposition: "accepted" }),
              finding(2, { fixLocation: "another-item" }),
              finding(3, { severity: "medium" }),
            ],
          }),
        ],
      }),
      "paused",
    ],
    ["Stopped: P3 set aside", records([done(1), aside(3)], pending), "blocked"],
    [
      "Stopped by an error in P2, P3 set aside",
      records([phase(2, { state: "active" }), aside(3)], pending),
      "failed",
      "P2",
    ],
    ["Stopped after P1", records([done(1), phase(2)], pending), "paused", "P1"],
    [
      "Stopped in the final acceptance",
      records([done(1)], pending),
      "cancelled",
      "P1",
    ],
    [
      "Finished P1, as asked, not verified: 1 red check",
      records([done(1), phase(2)], pending, {
        deliverable: { ...lowered, restorable: true },
        phases: [
          line({
            checks: [
              { id: "lint", passed: false },
              { id: "old", passed: false, known: true },
            ] as Line["checks"],
          }),
        ],
      }),
      "until",
      "P1",
    ],
  ])("is said first: %s", (says, now, cause, at) => {
    expect(endOf(now, ends(now, cause, at)).says).toBe(says);
  });
  it("is stopped where only an earlier acceptance passed", () => {
    const now = records([done(1)], passed);
    const end = { cause: "cancelled", at: "P1", settled: false } as const;
    expect(endOf(now, end)).toEqual({
      says: "Stopped in the final acceptance",
      level: "warning",
    });
  });
  it("is a success only where nothing is left to say", () => {
    const level = (now: EndRecords, cause: BuildEnd["cause"]) =>
      endOf(now, ends(now, cause)).level;
    expect(level(records([done(1)], passed), "completed")).toBe("success");
    expect(level(records([done(1)], failed, judged), "unverified")).toBe(
      "warning",
    );
    expect(level(records([aside(3)], pending), "blocked")).toBe("warning");
    expect(level(records([phase(1)], pending), "failed")).toBe("error");
    // Also once all was finished: an error is never taken for a success.
    const over = records([done(1)], passed);
    expect(endOf(over, ends(over, "failed"))).toEqual({
      says: "Stopped by an error in the final acceptance",
      level: "error",
    });
  });
});

describe("checks that final acceptance did not run", () => {
  const notRun = [
    { id: "art", why: "nothing it reads changed since the base 0123456789ab" },
    { id: "docs", why: "passed at ba9876543210 on the same inputs" },
  ];
  const skipping = {
    ...passed,
    last: { commit: SHA, passed: true, notRun },
  } as Verification;
  it("are counted where a build is said to be finished, which stays a success", () => {
    const now = records([done(1)], skipping);
    expect(endOf(now, ends(now, "completed"))).toEqual({
      says: "Finished, 2 checks not run",
      level: "success",
    });
    const lines = endMessage(now, {
      end: ends(now, "completed"),
      ended: endOf(now, ends(now, "completed")),
      title: "Two files",
      branch: "feature/two-files",
      tip: SHA,
      done: ["P1"],
      reason: "Why it ended",
      report: "/r/report.md",
    }).split("\n");
    expect(lines[0]).toBe("Finished, 2 checks not run · Two files");
    expect(lines).toContain(
      "Not run: art (nothing it reads changed since the base 0123456789ab), docs (passed at ba9876543210 on the same inputs)",
    );
    // The closed row counts them, and names them only once it is opened.
    expect(
      endClosed(lines.join("\n"), now, {
        end: ends(now, "completed"),
        reason: "Why it ended",
        counted: true,
      }),
    ).toBe("Finished, 2 checks not run · Two files");
  });
  it("names every check that passed only when run again, whole, under the line that counts them", () => {
    const intermittent = Array.from({ length: 5 }, (_, i) => ({
      id: `${"long-check-name-".repeat(6)}${i}`,
      first: "ended with exit code 3",
      output: "loop/final.json",
    }));
    const now = records([done(1)], {
      ...passed,
      last: { commit: SHA, passed: true, intermittent },
    } as Verification);
    const ended = endOf(now, ends(now, "completed"));
    expect(ended.says).toBe("Finished, 5 checks passed only when run again");
    const lines = endMessage(now, {
      end: ends(now, "completed"),
      ended,
      title: "Two files",
      branch: "feature/two-files",
      tip: SHA,
      done: ["P1"],
      reason: "Why it ended",
      report: "/r/report.md",
    }).split("\n");
    const line = lines.find((l) => l.startsWith("Passed only when run again"));
    for (const { id } of intermittent)
      expect(line).toContain(`${id} (the first run ended with exit code 3)`);
  });
  it("are not said of an acceptance that ran all, nor of a build that did not finish", () => {
    const other = records([done(1)], passed);
    expect(endOf(other, ends(other, "completed")).says).toBe("Finished");
    const now = records([done(1)], skipping);
    const cut = { cause: "cancelled", at: "P1", settled: false } as const;
    expect(endOf(now, cut).says).toBe("Stopped in the final acceptance");
  });
});

describe("a build's last message", () => {
  const message = (
    now: EndRecords,
    cause: BuildEnd["cause"],
    reason = "Why it ended",
  ) =>
    endMessage(now, {
      end: ends(now, cause),
      ended: endOf(now, ends(now, cause)),
      title: "Two files",
      branch: "feature/two-files",
      tip: SHA,
      done: ["P1", "P2"],
      reason,
      report: "/r/report.md",
    }).split("\n");
  it("says what is not verified, what was decided and how to change it", () => {
    const now = records(
      [done(1), done(2)],
      failed,
      judged,
      [
        own(1, "finding"),
        own(2, "finding"),
        own(3, "round"),
        own(4, "check", { behavior: true }),
      ],
      ["D1"],
    );
    expect(message(now, "unverified")).toEqual([
      expect.stringMatching(
        /^Finished, not verified: 1 defect, .+, 1 note · Two files$/,
      ),
      "feature/two-files at bbbbbbbbbbbb · built P1 and P2",
      "Wrong in the product:",
      "  R2 unmet: no b.txt",
      "Red checks:",
      "  Check lint is red",
      "Could not be checked:",
      "  Check ui is red: the machine has no display",
      "  G1 was not judged",
      "Contradicts itself:",
      "  R1, C1: both cannot be",
      "No new commit can put right:",
      "  C2: the message has no footer",
      "Left open when a phase was committed:",
      "  P1, a.txt:1: It loses a line (still there: it does)",
      "Noted, and holds nothing back:",
      "  D1 and D2 say two things",
      "Decided for you: 2, and 1 more round of fixes",
      "  D4 · P1 · changes behavior: Choice 4 · Reason 4",
      "  D2 · P1: Choice 2 · Reason 2",
      "Decided for you in earlier builds: 1",
      'To change one, write here what you want instead, such as "D4: …". Why each was decided, and what else could be, is in /r/report.md',
      "/obj start runs the final acceptance again",
    ]);
  });
  it("is two lines where nothing is open and nothing was decided", () => {
    expect(
      message(records([done(1), done(2)], passed), "completed"),
    ).toHaveLength(2);
  });
  it("says why it stopped, and what is still to build", () => {
    const now = records([done(1), aside(3), phase(4)], pending);
    expect(message(now, "blocked").slice(0, 3)).toEqual([
      "Stopped: P3 set aside · Two files",
      "feature/two-files at bbbbbbbbbbbb · built P1 and P2 · still to build: P4",
      "Why it ended",
    ]);
  });
  const closed = (
    now: EndRecords,
    cause: BuildEnd["cause"],
    counted = true,
    reason = "Why it ended",
  ) =>
    endClosed(message(now, cause, reason).join("\n"), now, {
      end: ends(now, cause),
      reason,
      counted,
    }).split("\n");
  it("is how it ended and the title while its row is closed, whatever was decided", () => {
    const now = records([done(1), done(2)], passed, {}, [
      own(1, "finding", { behavior: true }),
      own(2, "round"),
    ]);
    expect(closed(now, "completed")).toEqual([
      "Finished, verified · Two files",
    ]);
    // Only where the chat lacks the row of one of them is their number said.
    expect(closed(now, "completed", false)).toEqual([
      "Finished, verified · Two files",
      "Decided for you: 1, and 1 more round of fixes",
    ]);
    expect(closed(records([done(1)], passed), "completed", false)).toEqual([
      "Finished, verified · Two files",
    ]);
  });
  it("keeps what is wrong in the closed row: what is unverified and how to run it again, why it stopped", () => {
    const unverified = records(
      [done(1), done(2)],
      failed,
      judged,
      [own(4, "check", { behavior: true })],
      ["D1"],
    );
    expect(closed(unverified, "unverified")).toEqual([
      expect.stringMatching(/^Finished, not verified: 1 defect, /),
      "/obj start runs the final acceptance again",
    ]);
    const aside = records(
      [done(1), phase(3, { state: "blocked", blockedOn: "D4" })],
      pending,
    );
    expect(closed(aside, "blocked", true, "P3 is blocked on D4")).toEqual([
      "Stopped: P3 set aside · Two files",
      "P3 is blocked on D4",
    ]);
    const broken = records([phase(1, { state: "active" })], pending);
    expect(
      closed(
        broken,
        "failed",
        true,
        "P1 stopped: no model. /obj start resumes it",
      ),
    ).toEqual([
      "Stopped by an error · Two files",
      "P1 stopped: no model. /obj start resumes it",
    ]);
  });
  it("has the model tell what was decided, where something was", () => {
    expect(endRequest({ says: "Finished", level: "success" }, "All done")).toBe(
      "The build ended: Finished. All done",
    );
    expect(
      endRequest(
        { says: "Finished", level: "success", decided: "2" },
        "All done",
      ),
    ).toBe(
      'The build ended: Finished. All done. It decided for the user (2), and the chat shows them only that number: in your next reply, tell them as "After a build ended" says',
    );
  });
  it("counts as the build's own what still stands, was not told before and is no phase set aside", () => {
    const now = records(
      [done(1)],
      passed,
      {},
      [
        own(1, "finding"),
        own(2, "round"),
        own(3, "aside", { state: "open", decision: undefined }),
        own(4),
        decision({ id: "D5" }),
      ],
      ["D4"],
    );
    expect(ids(decidedNow(now))).toEqual(["D1", "D2"]);
  });
  it("cuts a long list and says how many are left", () => {
    const many = Array.from({ length: 13 }, (_, n) => own(n + 1));
    const lines = message(records([done(1)], passed, {}, many), "completed");
    expect(lines).toContain("Decided for you: 13");
    expect(lines).toContain("  … 8 more in the report");
  });
});
