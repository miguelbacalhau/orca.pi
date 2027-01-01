import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Static, TSchema } from "typebox";
import { afterEach, describe, expect, onTestFinished, vi } from "vitest";
import { rereadRequest } from "../../../src/agents/code-review.ts";
import {
  acquireOwnership,
  ManualRecovery,
} from "../../../src/core/execution/api.ts";
import { refreshLogRoot } from "../../../src/session/agents/api.ts";
import { Awake } from "../../../src/workflows/orca/awake.ts";
import { takeCheckSlot } from "../../../src/workflows/orca/check-slot.ts";
import { checksFile } from "../../../src/workflows/orca/checks.ts";
import {
  type Command,
  type Finding,
  VERSION,
  type verificationSchema,
} from "../../../src/workflows/orca/contracts.ts";
import {
  renderDigest,
  renderReport,
} from "../../../src/workflows/orca/documents.ts";
import {
  type ActiveLoop,
  adHocRefusal,
  beyondCommits,
  builderReports,
  buildOf,
  copyStop,
  disputedItems,
  executorLock,
  failureLine,
  finalChoice,
  finalCommands,
  firstLimit,
  fixesSoFar,
  fixPhase,
  judgedAgain,
  LoopExecutor,
  latestAttempt,
  leftOut,
  lookedAgain,
  loopDir,
  mayOutdate,
  minorDifferences,
  NeedsPlan,
  nextPhase,
  openFindings,
  parseLoop,
  phaseReport,
  provedRed,
  recordReadings,
  loopRefusal as refusalOf,
  rulingFallback,
  rulingOf,
  rulingOptions,
  sharedRuns,
  staleStop,
  toldAs,
  unchangedChecks,
  untilRefusal,
  verifyFailure,
  waitingFor,
  withoutUnread,
  withRest,
} from "../../../src/workflows/orca/loop.ts";
import {
  countedAcceptance,
  emptyReport,
  type InstalledPlan,
  ranOf,
  recordPhase,
  settlesNothing,
  verdict,
} from "../../../src/workflows/orca/objective.ts";
import {
  ObjectiveOwner,
  sessionLock,
} from "../../../src/workflows/orca/objective-owner.ts";
import {
  createObjectiveWorktree,
  objectiveDigest,
} from "../../../src/workflows/orca/objective-session.ts";
import * as objectiveStore from "../../../src/workflows/orca/objective-store.ts";
import {
  addAdHocPhase,
  endSpike,
  installPlan,
  journalEvents,
  loadDecisions,
  loadPlan,
  loadRecords,
  loadReport,
  objectiveDir,
  planningLock,
  saveDecision,
  saveProposal,
  startSpike,
  stateOf,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import { decide } from "../../../src/workflows/orca/objective-tools.ts";
import {
  liveDigest,
  objectiveListing,
  phaseDetails,
} from "../../../src/workflows/orca/objective-view.ts";
import type { Pause } from "../../../src/workflows/orca/outage.ts";
import type { StopPoint } from "../../../src/workflows/orca/pipeline.ts";
import { findingsTurnRules } from "../../../src/workflows/orca/prompts.ts";
import { Runtime } from "../../../src/workflows/orca/runtime.ts";
import {
  attemptJournals,
  attemptSessions,
  objectiveSessions,
  recordedAgents,
} from "../../../src/workflows/orca/sessions.ts";
import {
  AgentOutage,
  type StageRunner,
  stageRunner,
} from "../../../src/workflows/orca/stage-runner.ts";
import * as store from "../../../src/workflows/orca/store.ts";
import { event, events } from "../../../src/workflows/orca/store.ts";
import {
  spawnScripted,
  stuckSystem,
} from "../../core/subagents/fixtures/children.ts";
import {
  piCompaction,
  piReply,
  type RpcChild,
  type RpcTurn,
  rpcSpawn,
} from "../../core/subagents/fixtures/rpc.ts";
import { commitFile, exec, git } from "../../core/worktree/fixture.ts";
import { logRootOf } from "../../log-root.ts";
import { it } from "../../shard.ts";
import {
  answer,
  contextOf,
  fixture,
  judged,
  judges,
  type StageScript,
  type StageScriptRequest,
  scriptRunner,
} from "./fixture.ts";
import {
  decision,
  draft,
  installed,
  objective,
  phase,
  planApproved,
  SHA,
} from "./objective-fixture.ts";

/**
 * While `spawn` is set, a session a stage runner opens is the runner's own
 * over that spawn: the real lifecycle, pi adapter and recording, on a
 * scripted `pi --mode rpc` child.
 */
const scriptedPi = vi.hoisted(() => ({
  spawn: undefined as
    | import("../../core/subagents/fixtures/children.ts").ScriptedProcesses
    | undefined,
}));
// Two test harnesses beside pi, for the rows a loop freezes.
vi.mock("../../../src/core/subagents/api.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../../src/core/subagents/api.ts")>();
  const { withTestHarnesses } = await import(
    "../../core/subagents/fixtures/harnesses.ts"
  );
  const { openScripted } = await import(
    "../../core/subagents/fixtures/children.ts"
  );
  const openAgentSession: typeof original.openAgentSession = (
    parent,
    definition,
    opts,
  ) =>
    scriptedPi.spawn
      ? openScripted(parent, definition, opts, scriptedPi.spawn)
      : original.openAgentSession(parent, definition, opts);
  return { ...withTestHarnesses(original), openAgentSession };
});

// A build asks git hundreds of times: not through the gate, here.
vi.mock("../../../src/core/execution/api.ts", async (importOriginal) => {
  const { gitUngated } = await import("../../core/execution/ungated.ts");
  return gitUngated(await importOriginal());
});

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const high = (id = "F1"): Finding & { fixLocation: "local-code" } => ({
  id,
  severity: "high",
  location: "a.txt:1",
  rationale: "Wrong content",
  disposition: "open",
  evidence: "a.txt holds the wrong line",
  fixLocation: "local-code",
});

type Assessment = Static<typeof verificationSchema>;
interface Script {
  /** The review's findings for `key`'s `round`-th review (from 0). */
  review?: (key: string, round: number) => Finding[];
  /** What a repair writes into the item's files; the implementer's line by default. */
  repair?: (key: string, round: number) => string;
  /** The findings `key`'s `round`-th repair (from 0) declines. */
  declines?: (
    key: string,
    round: number,
  ) => Array<{ finding: string; reason: string }>;
  /** Runs first; a defined result answers the request. */
  hook?: (
    request: StageScriptRequest,
    context: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
  /** Requirement and design ids the verifier says are unmet. */
  unmet?: string[];
  /** Those it says it judged by running the product. */
  tried?: string[];
  /** Those of `unmet` that no new commit can put right. */
  past?: string[];
  /** The entries its `run`-th answer (from 0) leaves out. */
  omits?: (run: number) => string[];
  /** What else the verifier returns. */
  blockers?: Assessment["blockers"];
  conflicts?: Assessment["conflicts"];
  history?: Assessment["history"];
  differences?: Assessment["differences"];
  /** What it says of the findings it is handed. */
  found?: () => Assessment["open"];
}
function scripted(script: Script = {}) {
  const trace: string[] = [];
  const reviews = new Map<string, number>();
  const repairs = new Map<string, number>();
  let inspections = 0;
  const mock = vi.fn<StageScript>(
    async <T extends TSchema>(request: StageScriptRequest<T>) => {
      if (
        request.stage === "code-review" &&
        request.prompt.includes("Compare the failing command")
      ) {
        // The reviewer's judgment, scripted: lines starting "time " are noise.
        const { original, current } = JSON.parse(request.prompt) as {
          original: { detail: string };
          current: { detail: string };
        };
        const failures = (detail: string) =>
          detail
            .split("\n")
            .filter((line) => !line.startsWith("time "))
            .join("\n");
        return {
          same: failures(original.detail) === failures(current.detail),
          reason: "Compared the failures",
        } as Static<T>;
      }
      trace.push(request.stage);
      const context = contextOf(request);
      const override = await script.hook?.(request, context);
      if (override !== undefined) return override as Static<T>;
      const item = context.item as {
        id: string;
        title: string;
        files: string[];
      };
      const cwd = request.options.cwd as string;
      const write = (line: string) => {
        for (const file of item.files.length ? item.files : ["notes.txt"])
          fs.writeFileSync(path.join(cwd, file), line);
      };
      switch (request.stage) {
        case "implement":
          write(`${item.id}\n`);
          return {
            message: `feat: ${item.title}`,
            summary: "Wrote it",
            declines: [],
            status: "done",
            questions: [],
            readings: [],
          } as Static<T>;
        case "repair": {
          const round = repairs.get(item.id) ?? 0;
          repairs.set(item.id, round + 1);
          write(script.repair?.(item.id, round) ?? `${item.id}\n`);
          return {
            message: `feat: ${item.title}`,
            summary: "Repaired",
            status: "done",
            questions: [],
            declines: script.declines?.(item.id, round) ?? [],
            readings: [],
          } as Static<T>;
        }
        case "code-review": {
          const round = reviews.get(item.id) ?? 0;
          reviews.set(item.id, round + 1);
          return {
            findings: script.review?.(item.id, round) ?? [],
          } as Static<T>;
        }
        case "verify": {
          const omitted = script.omits?.(inspections++) ?? [];
          const asked = (context.judge as string[] | undefined) ?? [
            ...["R1", "R2", "G7", "C1"],
          ];
          return {
            coverage: asked
              .filter((id) => !omitted.includes(id))
              .map((id) => ({
                briefId: id,
                met: !script.unmet?.includes(id),
                evidence: id,
                by: script.tried?.includes(id) ? "trying" : "reading",
                ...(script.past?.includes(id) ? { remedy: "none" } : {}),
              })),
            differences: script.differences ?? [],
            conflicts: script.conflicts ?? [],
            history: script.history ?? [],
            blockers: script.blockers ?? [],
            ...(script.found ? { open: script.found() } : {}),
          } as Static<T>;
        }
        default:
          throw new Error(`Unexpected stage ${request.stage}`);
      }
    },
  );
  /** The requests of `stage`, for item `id` when given. */
  const calls = (stage: string, id?: string) =>
    mock.mock.calls
      .map(([request]) => request)
      .filter(
        (request) =>
          request.stage === stage &&
          (id === undefined || contextOf(request)?.item?.id === id),
      );
  return { trace, agent: mock as unknown as StageScript, calls };
}

const CHECKS = {
  provenance: { derivedAt: "2026-11-06T12:00:00.000Z", sources: {} },
  checks: [
    { id: "lint", run: "test -d .", timeout: 60, gate: "phase" },
    { id: "e2e", run: "true", timeout: 60, gate: "final" },
  ],
};

async function setup(
  agent: StageScript,
  options: {
    checks?: boolean;
    plan?: boolean;
    lint?: string;
    /** One more check, beside lint. */
    types?: string;
    e2e?: string;
    /** The final checks, in place of e2e. */
    final?: object[];
    /** The plan's, in place of the two that it has. */
    phases?: ReturnType<typeof phase>[];
  } = {},
) {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const created = await createObjectiveWorktree(exec, f.repo, {
    idea: "Two files",
    base: "main",
    cwd: f.bare.main,
  });
  const key = created.key;
  updateObjective(f.repo, key, {
    outcome: "Deliver two independent files",
    requirements: [
      { id: "R1", text: "Deliver a.txt" },
      { id: "R2", text: "Deliver b.txt" },
    ],
    constraints: [{ id: "C1", text: "Write nothing outside a.txt and b.txt" }],
    design: [{ id: "G7", title: "Own name", text: "Each file names itself" }],
  });
  saveDecision(f.repo, key, {
    question: "Which line ending?",
    state: "decided",
    source: "discussion",
    options: ["LF", "CRLF"],
    decision: "LF",
  });
  if (options.plan !== false) {
    // P1 is bound to the objective's design point; P2 cites none.
    const proposal = saveProposal(
      f.repo,
      key,
      draft(options.phases ?? [phase(1, { design: ["G7"] }), phase(2)]),
    );
    installPlan(f.repo, key, proposal.number);
  }
  if (options.checks !== false) {
    fs.mkdirSync(path.dirname(checksFile(f.repo.root)), { recursive: true });
    fs.writeFileSync(
      checksFile(f.repo.root),
      JSON.stringify({
        ...CHECKS,
        checks: CHECKS.checks.flatMap((c) =>
          c.id === "lint" && options.lint
            ? [
                { ...c, run: options.lint },
                ...(options.types
                  ? [{ ...c, id: "types", run: options.types }]
                  : []),
              ]
            : c.id === "e2e" && options.final
              ? options.final
              : c.id === "e2e" && options.e2e
                ? [{ ...c, run: options.e2e }]
                : [c],
        ),
      }),
    );
  }
  const judge = judges();
  const decisions = judged(judge);
  const executor = new LoopExecutor(f.pi, {
    decisions,
    agent: scriptRunner(agent),
    preflight: async () => {},
  });
  // As a session does before it builds.
  let open = true;
  const owner = new ObjectiveOwner(
    (loaded) => open && loaded === key,
    () => [],
    () => ({ name: undefined, cwd: f.bare.main }),
  );
  owner.claim(f.repo, key);
  cleanups.unshift(() => {
    open = false;
    owner.settle();
  });
  const worktree = created.worktree;
  const plan = () => loadPlan(f.repo, key);
  const state = (id: string) => plan()?.phases.find((p) => p.id === id);
  const notices = () =>
    f.pi.appendEntry.mock.calls.map(([, data]) =>
      String((data as { text?: string }).text ?? JSON.stringify(data)),
    );
  return {
    ...f,
    key,
    worktree,
    executor,
    judge,
    decisions,
    plan,
    state,
    notices,
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const run = async (s: Setup, options = {}) => {
  const loop = await s.executor.start(s.ctx, s.repo, s.key, options);
  return { loop, outcome: await loop.done };
};

/** Stop one build at its first request of this kind. Earlier and resumed runs pass through. */
function interruptAt(stage: "verify" | "code-review") {
  let active: ActiveLoop | undefined;
  const script = scripted({
    hook(request) {
      if (!active || request.stage !== stage) return;
      active.stop("now");
      active = undefined;
      throw new Error("killed");
    },
  });
  return {
    ...script,
    async interrupt(start: Promise<ActiveLoop>) {
      active = await start;
      const outcome = await active.done;
      expect(active, `Build ended before reaching ${stage}`).toBeUndefined();
      return outcome;
    },
  };
}

async function interruptedVerification(
  options: Parameters<typeof setup>[1] = {},
) {
  const { agent, calls, interrupt } = interruptAt("verify");
  const s = await setup(agent, options);
  const outcome = await interrupt(s.executor.start(s.ctx, s.repo, s.key));
  expect(outcome.reason).toMatch(/^Stopped during final acceptance/);
  return { s, agent, calls };
}

const notesPhase = (title = "Add notes", id = "N1") => ({
  title,
  goal: "notes.txt exists",
  design: [],
  acceptance: [
    { id, command: "test", args: ["-f", "notes.txt"], timeout: 10000 },
  ],
});

/** The message that the last build ended with, a line each. */
const lastWords = (s: Setup) =>
  (s.notices().findLast((text) => text.includes(" · Two files\n")) ?? "").split(
    "\n",
  );

/** Every file of the objective's records, locks included, as it reads. */
const recorded = (s: Setup) => {
  const root = objectiveDir(s.repo, s.key);
  return Object.fromEntries(
    fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .map((file) => [
        path.relative(root, file),
        fs.readFileSync(file, "utf8"),
      ]),
  );
};
/** Why a start is refused, which records nothing and holds nothing after it. */
const refusal = async (s: Setup, options = {}, executor = s.executor) => {
  const before = recorded(s);
  const error = await executor.start(s.ctx, s.repo, s.key, options).then(
    () => undefined,
    (error: Error) => error,
  );
  expect(recorded(s)).toEqual(before);
  expect(executor.active.size + executor.starting.size).toBe(0);
  expect(fs.existsSync(executorLock(s.repo, s.key))).toBe(false);
  return error?.message;
};

const MEANWHILE =
  "The objective, its plan, the checks or the branch changed while the build was getting ready, so nothing was started: /obj start again";

/** What `loopRefusal` says. */
const loopRefusal = (...args: Parameters<typeof refusalOf>) =>
  refusalOf(...args)?.message;

describe("what a final acceptance found", () => {
  const requirements = [{ id: "R1" }, { id: "R2" }];
  const design = [
    { id: "G1", title: "Own name" },
    { id: "G2", title: "Endings" },
  ];
  const constraints = [{ id: "C1", text: "Write no other file" }];
  const spec = { requirements, design, constraints };
  const covered = (
    met: Record<string, boolean>,
    more: Partial<Assessment> = {},
  ): Assessment => ({
    coverage: Object.entries(met).map(([briefId, ok]) => ({
      briefId,
      met: ok,
      evidence: `saw ${briefId}`,
      by: "reading" as const,
    })),
    differences: [],
    conflicts: [],
    history: [],
    blockers: [],
    ...more,
  });
  const all = { R1: true, R2: true, G1: true, G2: true, C1: true };
  const failed = (assessment: Assessment, red: string[] = []) =>
    verifyFailure(
      red.map((id) => ({ id, ok: false, detail: "" })),
      assessment,
      new Map(),
      spec,
    );
  const difference = (briefId: string) => ({
    briefId,
    difference: `${briefId} names assertName, the test calls assertExactName`,
    nothingLost: "it checks the same and more",
  });
  it("passes when every requirement, design point and constraint is met", () => {
    const failure = verifyFailure(
      [{ id: "A1", ok: true, detail: "" }],
      covered(all),
      new Map(),
      spec,
    );
    expect(failure).toEqual({
      regressions: [],
      gaps: [],
      conflicts: [],
      history: [],
      unjudged: [],
      excused: [],
      noted: { history: [], conflicts: [] },
    });
    expect(failureLine(failure)).toBe("");
  });
  it("passes with faults that are in commit messages alone, and with the build's own decisions at odds", () => {
    const only = covered(all, {
      history: [
        {
          ids: ["C1"],
          problem: "no Refs footer.",
          commits: [SHA],
          checks: ["commits"],
          messageOnly: true,
        },
      ],
      conflicts: [{ ids: ["D3", "D4"], why: "D4 has another colour." }],
    });
    only.coverage[4] = { ...only.coverage[4], met: false, remedy: "message" };
    const judge = (assessment: Assessment, own: string[]) =>
      verifyFailure(
        [{ id: "commits", ok: false, detail: "" }],
        assessment,
        new Map(),
        spec,
        undefined,
        { own },
      );
    const passed = judge(only, ["D3", "D4"]);
    expect(failureLine(passed)).toBe("");
    expect(passed.noted).toMatchObject({
      history: [{ ids: ["C1"], checks: ["commits"] }],
      conflicts: [{ ids: ["D3", "D4"] }],
    });
    // One that is not met is open all the same: the one that gives way is met.
    const D3 = { briefId: "D3", met: false, evidence: "x", by: "reading" };
    const against = { ...only, coverage: [...only.coverage, D3 as never] };
    expect(judge(against, ["D3", "D4"]).gaps.map((g) => g.id)).toEqual(["D3"]);
    // Every id of that run is told with the message, one accepted as red too.
    expect(
      verifyFailure(
        [
          { id: "commits", ok: false, detail: "" },
          { id: "A1", ok: false, detail: "", ranAs: "commits" },
        ],
        only,
        new Map([["A1", "proven"]]),
        spec,
        undefined,
        { own: ["D3", "D4"] },
      ).noted.history[0].checks,
    ).toEqual(["commits", "A1"]);
    // One of them is the user's: only they resolve it.
    expect(judge(only, ["D3"]).conflicts).toHaveLength(1);
    // Anything else in the commits is open, and so is its check.
    const secret = {
      ...only,
      history: only.history.map(({ messageOnly: _, ...h }) => h),
    };
    expect(judge(secret, ["D3", "D4"])).toMatchObject({
      regressions: ["commits"],
      gaps: [{ id: "C1", beyond: true }],
      history: [{ ids: ["C1"] }],
      noted: { history: [] },
    });
    // So is an entry that the past breaks beside the message, which is noted.
    const past = covered(all, { history: only.history });
    past.coverage[4] = { ...past.coverage[4], met: false, remedy: "none" };
    expect(failureLine(judge(past, []))).toBe("C1 unmet (Write no other file)");
    // And one whose message nobody named.
    const unnamed = { ...only, history: [] };
    expect(judge(unnamed, [])).toMatchObject({
      gaps: [{ id: "C1", beyond: true }],
    });
    // A gap beside it is repaired, and not proven with the linter.
    const gap = covered({ ...all, R1: false }, { history: only.history });
    expect([...beyondCommits(judge(gap, []))]).toEqual(["C1", "check commits"]);
  });
  it("has no fix phase for a red check that says nothing of the delivery, and does not pass with it", () => {
    const said = (more: object) =>
      covered(all, {
        excused: [
          {
            check: "A1",
            cause: "obsolete",
            decision: "D7",
            evidence: "it expects the old name.",
            ...more,
          } as NonNullable<Assessment["excused"]>[number],
        ],
      });
    const judge = (more: object, project: string[] = []) =>
      verifyFailure(
        [
          { id: "A1", ok: false, detail: "" },
          { id: "A2", ok: false, detail: "", ranAs: "A1" },
        ],
        said(more),
        new Map(),
        spec,
        undefined,
        { decided: ["D7"], project },
      );
    const obsolete = judge({});
    expect(obsolete).toMatchObject({
      regressions: [],
      excused: [
        {
          id: "A1",
          also: ["A2"],
          cause: "obsolete",
          why: "D7: it expects the old name",
        },
      ],
    });
    expect(failureLine(obsolete)).toBe(
      "check A1 (A2 asks for it too) is out of date since D7: it expects the old name",
    );
    const none = { added: 0, tried: [] };
    expect(finalChoice(obsolete, new Set(), none, () => undefined)).toEqual({
      option: "unverified",
      reason:
        "only a changed plan replaces a command that a decision or a later phase outdated",
    });
    // A phase of the plan may have ended one of the repository's too.
    const by = (phase: string) =>
      verifyFailure(
        [{ id: "A1", ok: false, detail: "" }],
        said({ decision: phase }),
        new Map(),
        spec,
        undefined,
        {
          decided: ["D7"],
          project: ["A1"],
          outdates: (id, ids) => id === "P2" && ids.includes("A1"),
        },
      );
    expect(by("P2").excused).toMatchObject([{ id: "A1", cause: "obsolete" }]);
    expect(by("P3").regressions).toEqual(["A1"]);
    // Never a check of the repository's, nor by a decision that nobody made.
    expect(judge({}, ["A2"]).regressions).toEqual(["A1", "A2"]);
    expect(judge({ decision: "D8" }).regressions).toEqual(["A1", "A2"]);
    expect(judge({ decision: undefined }).regressions).toEqual(["A1", "A2"]);
    // Also where that one is accepted as red.
    expect(
      verifyFailure(
        [
          { id: "make", ok: false, detail: "" },
          { id: "A1", ok: false, detail: "", ranAs: "make" },
        ],
        said({}),
        new Map([["make", "proven"]]),
        spec,
        undefined,
        { decided: ["D7"], project: ["make"] },
      ),
    ).toMatchObject({ regressions: ["A1"], excused: [] });
    // What the machine did not let run may be any check.
    const machine = judge({ cause: "machine", evidence: "no display" }, ["A1"]);
    expect(failureLine(machine)).toBe(
      "check A1 (A2 asks for it too) could not run on this machine: no display",
    );
    expect(
      finalChoice(machine, new Set(), none, () => undefined),
    ).toMatchObject({ option: "unverified" });
  });
  it("asks a second look about no blocker that no new commit could put right", () => {
    const blocker = (briefId: string, remedy?: "none") => ({
      ...{
        briefId,
        problem: `${briefId} ${remedy ?? "blocks"}`,
        by: "reading" as const,
      },
      ...(remedy ? { remedy } : {}),
    });
    const before = covered(
      { ...all, R2: false },
      {
        blockers: [blocker("D1", "none"), blocker("D1"), blocker("R1", "none")],
      },
    );
    const open = openFindings(before, Object.keys(all), [
      { id: "D1", beyond: true },
      { id: "D1" },
      { id: "R1" },
    ]);
    // R1's is asked about, as a red check proves it (it is not `beyond`).
    expect(open.map((o) => [o.id, o.about])).toEqual([
      ["O1", "D1"],
      ["O2", "R1"],
    ]);
    const look = covered(
      { R2: true },
      { open: open.map(({ id }) => ({ id, gone: true, evidence: "gone" })) },
    );
    expect(lookedAgain(before, look, ["R2"], open).blockers).toEqual([
      blocker("D1", "none"),
    ]);
  });
  it("keeps an entry beyond repair as it is, also where a blocker on it is asked about", () => {
    const before = covered(
      { ...all, R1: false, R2: false },
      {
        blockers: [{ briefId: "R1", problem: "crashes", by: "reading" }],
      },
    );
    for (const c of before.coverage)
      if (c.briefId === "R1") Object.assign(c, { remedy: "none" });
    const { gaps, unjudged } = failed(before);
    const entries = Object.keys(all);
    const judge = judgedAgain({ gaps, unjudged }, entries);
    expect(judge).toEqual(["R2"]);
    const open = openFindings(before, entries, gaps);
    expect(open).toEqual([{ id: "O1", about: "R1", what: "crashes" }]);
    const look = covered(all, {
      open: [{ id: "O1", gone: true, evidence: "it does not" }],
    });
    expect(failed(lookedAgain(before, look, judge, open)).gaps).toMatchObject([
      { id: "R1", text: "R1 unmet", beyond: true },
    ]);
    // By the blocker alone it is judged anew, and so is one nobody judged.
    const blocked = [{ id: "R1", text: "R1: crashes" }];
    expect(
      judgedAgain(
        { gaps: blocked, unjudged: [{ id: "G1", text: "G1" }] },
        entries,
      ),
    ).toEqual(["R1", "G1"]);
  });
  it("asks a second look nothing of an entry that a commit message alone breaks", () => {
    const before = covered(all);
    before.coverage.push({
      ...{ briefId: "D1", met: false, evidence: "no footer" },
      ...{ by: "reading", remedy: "message" },
    });
    // It is told as a note, so the failure has no gap of it.
    expect(openFindings(before, Object.keys(all), [{ id: "R2" }])).toEqual([]);
    // A red check proves it: then it has one, and is asked about.
    expect(
      openFindings(before, Object.keys(all), [{ id: "D1" }]),
    ).toMatchObject([{ about: "D1" }]);
  });
  it("takes from a second look only what it says of what was open", () => {
    const before = covered(
      { ...all, R1: false, R2: false },
      {
        blockers: [
          { briefId: "outcome", problem: "no footer", by: "reading" },
          { briefId: "outcome", problem: "crashes", by: "trying" },
        ],
        differences: [
          { briefId: "D1", difference: "keeps both", nothingLost: "none" },
        ],
      },
    );
    const open = [
      { id: "O3", about: "D1", what: "keeps both" },
      { id: "O1", about: "outcome", what: "no footer" },
      { id: "O2", about: "outcome", what: "crashes" },
    ];
    const look = covered(
      { R1: true, G1: false },
      {
        open: [
          { id: "O1", gone: true, evidence: "it has one" },
          { id: "O3", gone: true, evidence: "D1 asks for both" },
          { id: "O2", gone: false, evidence: "still" },
        ],
      },
    );
    const after = lookedAgain(before, look, ["R1", "R2"], open);
    // Of R2 it said nothing, and of G1 it was not asked.
    expect(failed(after).gaps.map((g) => g.text)).toEqual([
      "R2 unmet",
      "outcome: crashes",
    ]);
    // A check of the machine's ran again, and is excused by the new word alone.
    const display = {
      check: "A1",
      cause: "machine" as const,
      evidence: "no display",
    };
    const asleep = { ...before, excused: [display] };
    expect(lookedAgain(asleep, look, [], []).excused).toEqual([]);
    expect(
      lookedAgain(before, { ...look, excused: [display] }, [], []).excused,
    ).toEqual([display]);
    // Of two that read alike the one that is said to be gone goes.
    const twin = { ...before.blockers[0], by: "trying" as const };
    const alike = lookedAgain(
      { ...before, blockers: [before.blockers[0], twin] },
      { ...look, open: [{ id: "O1", gone: true, evidence: "it has one" }] },
      [],
      [open[1], { ...open[1], id: "O2" }],
    );
    expect(alike.blockers).toHaveLength(1);
    // Said both ways, it is not gone.
    const both = [
      ...(look.open ?? []),
      { id: "O1", gone: false, evidence: "not everywhere" },
    ];
    expect(
      failed(lookedAgain(before, { ...look, open: both }, [], open)).gaps.map(
        (g) => g.text,
      ),
    ).toContain("outcome: no footer");
    // It may have found the same in the commits.
    const secret = { ids: ["outcome"], problem: "a key", commits: [SHA] };
    expect(
      lookedAgain(before, { ...look, history: [secret] }, [], open).history,
    ).toEqual([secret]);
    // Also of an entry it was not asked for: it is where a phase's finding went.
    const over = [{ id: "P1-1", about: "P1", what: "a key in a.txt" }];
    const clean = covered(all);
    const moved = lookedAgain(
      clean,
      covered(
        {},
        {
          history: [secret],
          open: [{ ...over[0], gone: true, evidence: "out of a.txt" }],
        },
      ),
      [],
      over,
    );
    expect(failureLine(failed(moved))).toContain("a key");
    // An answer that says nothing clears nothing.
    expect(failed(lookedAgain(before, covered({}), ["R1"], open))).toEqual(
      failed(before),
    );
  });
  it("is every red check, and what is not met, beside what nobody judged and the rest", () => {
    const failure = failed(
      covered(
        { R1: true, R2: false, G1: false, C1: false },
        {
          blockers: [{ briefId: "D1", problem: "writes CRLF", by: "reading" }],
          conflicts: [{ ids: ["G2", "D3"], why: "the code follows D3" }],
        },
      ),
      ["A1"],
    );
    expect(failure).toEqual({
      regressions: ["A1"],
      gaps: [
        { id: "R2", text: "R2 unmet", why: "saw R2" },
        { id: "G1", text: "spec: G1 Own name", why: "saw G1" },
        {
          id: "C1",
          text: "C1 unmet",
          why: "saw C1",
          asks: "Write no other file",
        },
        { id: "D1", text: "D1: writes CRLF" },
      ],
      conflicts: [{ ids: ["G2", "D3"], why: "the code follows D3" }],
      history: [],
      unjudged: [{ id: "G2", text: "G2 Endings" }],
      excused: [],
      noted: { history: [], conflicts: [] },
    });
    expect(failureLine(failure)).toBe(
      "check A1; R2 unmet; spec: G1 Own name; C1 unmet (Write no other file); D1: writes CRLF; conflict: G2, D3 — the code follows D3; not judged: G2",
    );
  });
  it("holds a requirement or design point judged twice to every judgment of it", () => {
    const twice = covered({ ...all, G1: false });
    twice.coverage.push(
      { briefId: "R2", met: true, evidence: "y", by: "reading" },
      { briefId: "G1", met: true, evidence: "y", by: "reading" },
    );
    expect(failed(twice).gaps.map((g) => g.text)).toEqual([
      "spec: G1 Own name",
    ]);
  });
  it("takes what nobody judged for no gap and no pass, and has no fix phase for it", () => {
    const nothing = failed(covered({}));
    expect(nothing.gaps).toEqual([]);
    expect(nothing.unjudged).toEqual([
      { id: "R1", text: "R1" },
      { id: "R2", text: "R2" },
      { id: "G1", text: "G1 Own name" },
      { id: "G2", text: "G2 Endings" },
      { id: "C1", text: "C1", asks: "Write no other file" },
    ]);
    // Many are a count with an example.
    expect(failureLine(nothing)).toBe("not judged: R1 and 4 more");
    expect(choose(nothing)).toEqual({
      option: "unverified",
      reason: "no fix phase can judge what the verifier left out",
    });
    const { G2: _, ...some } = all;
    const conflicts = [{ ids: ["R1", "D3"], why: "they demand opposites" }];
    expect(choose(failed(covered(some, { conflicts })))).toEqual({
      option: "unverified",
      reason:
        "only a changed spec resolves the conflict, and no fix phase can judge what the verifier left out",
    });
    // What is really missing beside it is repaired, and that alone.
    expect(choose(failed(covered({ ...some, R2: false })))).toMatchObject({
      option: "fix",
      open: ["R2"],
    });
  });
  it("takes from a second inspection only what it was asked for", () => {
    const { G2: _g, C1: _c, ...judged } = all;
    const first = covered(
      { ...judged, R2: false },
      { conflicts: [{ ids: ["C1", "D1"], why: "known" }] },
    );
    const asked = leftOut(first, ["R1", "R2", "G1", "G2", "C1"]);
    expect(asked).toEqual(["G2", "C1"]);
    const blocker = (briefId: string) => ({
      briefId,
      problem: "x",
      by: "reading" as const,
    });
    const rest = covered(
      { R1: false, R2: true, G2: true, C1: false },
      {
        differences: [difference("G2"), difference("G1")],
        blockers: [blocker("C1"), blocker("R1")],
        conflicts: [
          { ids: ["D1", "C1"], why: "known" },
          { ids: ["D1", "C1"], why: "another problem" },
          { ids: ["G2", "R1"], why: "new" },
          { ids: ["R1", "D2"], why: "not asked" },
        ],
      },
    );
    const whole = withRest(first, rest, asked);
    expect(whole.coverage.map((c) => [c.briefId, c.met])).toEqual([
      ["R1", true],
      ["R2", false],
      ["G1", true],
      ["G2", true],
      ["C1", false],
    ]);
    expect(whole.differences.map((d) => d.briefId)).toEqual(["G2"]);
    expect(whole.blockers).toEqual([blocker("C1")]);
    expect(whole.conflicts.map((c) => c.why)).toEqual([
      "known",
      "another problem",
      "new",
    ]);
    expect(leftOut(whole, ["R1", "R2", "G1", "G2", "C1"])).toEqual([]);
  });
  /** A trailer in the message of each of `commits`, which breaks `ids`. */
  const trailer = (ids: string[], ...commits: string[]) => ({
    ids,
    problem: "the message has a trailer that is not allowed.",
    commits,
  });
  /** `ids` not met, and only for what `history` says. */
  const only = (ids: string[], assessment: Assessment): Assessment => ({
    ...assessment,
    coverage: assessment.coverage.map((c) =>
      ids.includes(c.briefId) ? { ...c, met: false, remedy: "none" } : c,
    ),
  });
  const REWRITE =
    "only a rewrite of the branch's history puts right what is wrong in its commits";
  it("has no fix phase for what is wrong in the commits, and says why", () => {
    const history = [trailer(["C1"], SHA)];
    const failure = failed(only(["C1"], covered(all, { history })));
    expect(failure.gaps).toMatchObject([{ id: "C1", beyond: true }]);
    expect(failureLine(failure)).toBe(
      `C1 (Write no other file): the message has a trailer that is not allowed (in commit ${SHA.slice(0, 7)})`,
    );
    expect(choose(failure)).toEqual({ option: "unverified", reason: REWRITE });
    // It fails the acceptance also where the entry was called met, or it is none's.
    for (const ids of [["C1"], ["outcome"]]) {
      const said = failed(covered(all, { history: [trailer(ids, SHA)] }));
      expect(failureLine(said)).toContain("a trailer that is not allowed");
      expect(choose(said)).toEqual({ option: "unverified", reason: REWRITE });
    }
    // Many commits are a count with an example.
    const many = ["a1", "b2", "c3", "d4"].map((c) => c.repeat(20));
    const line = (commits: string[]) =>
      failureLine(
        failed(covered(all, { history: [trailer(["C1"], ...commits)] })),
      );
    expect(line(many)).toContain("(in commit a1a1a1a and 3 more)");
    expect(line(many.slice(2))).toContain("(in commits c3c3c3c, d4d4d4d)");
  });
  it("says each kind of thing that no fix phase can do anything about", () => {
    const { G2: _, ...some } = all;
    const history = [trailer(["C1"], SHA)];
    const conflicts = [{ ids: ["R1", "D3"], why: "they demand opposites" }];
    const reason = (met: Record<string, boolean>, more: Partial<Assessment>) =>
      choose(failed(only(["C1"], covered(met, more)))).reason;
    const spec = "only a changed spec resolves the conflict";
    const left = "no fix phase can judge what the verifier left out";
    expect(reason(all, { history, conflicts })).toBe(`${spec}, and ${REWRITE}`);
    expect(reason(some, { history })).toBe(`${REWRITE}, and ${left}`);
    expect(reason(some, { history, conflicts })).toBe(
      `${spec}, ${REWRITE}, and ${left}`,
    );
  });
  it("still repairs an entry that also falls short otherwise, and what else is open", () => {
    const history = [trailer(["C1", "R1"], SHA)];
    // Without the mark the entry has a gap of its own.
    const both = failed(
      only(["R1"], covered({ ...all, C1: false, R2: false }, { history })),
    );
    expect(both.gaps.map((g) => [g.id, g.beyond])).toEqual([
      ["R1", true],
      ["R2", undefined],
      ["C1", undefined],
    ]);
    expect(choose(both, none)).toMatchObject({
      option: "fix",
      open: ["R2", "C1"],
    });
    expect([...beyondCommits(both)]).toEqual(["R1"]);
    // Nor is an entry beyond repair that another judgment has short.
    const twice = only(["C1"], covered(all, { history }));
    twice.coverage.push({
      ...{ briefId: "C1", met: false, evidence: "writes c", by: "reading" },
    });
    expect(failed(twice).gaps).toEqual([
      expect.not.objectContaining({ beyond: true }),
    ]);
    // What a blocker says is a gap, and a red check is red.
    const blocked = covered(all, {
      history,
      blockers: [{ briefId: "C1", problem: "x", by: "reading" }],
    });
    expect(failed(blocked).gaps.map((g) => g.id)).toEqual(["C1"]);
    expect(choose(failed(covered(all, { history }), ["A2"]))).toMatchObject({
      option: "fix",
      open: ["check A2"],
    });
  });
  it("has no fix phase for a check that is red for the commits alone, and copies it into none", () => {
    const fault = { ...trailer(["outcome"], SHA), checks: ["A2", "A1", "X"] };
    const history = [fault];
    const failure = failed(covered(all, { history }), ["A2"]);
    // It is red all the same; what did not fail here is not named for it.
    expect(failure.regressions).toEqual(["A2"]);
    expect(failure.history[0].checks).toEqual(["A2"]);
    expect(failureLine(failure)).toMatch(/^check A2; outcome: /);
    expect(choose(failure)).toEqual({ option: "unverified", reason: REWRITE });
    // One that was accepted is no regression, and nothing to excuse.
    const known = verifyFailure(
      [{ id: "A2", ok: false, detail: "" }],
      covered(all, { history }),
      new Map([["A2", "known"]]),
      spec,
    );
    expect(known.history[0].checks).toEqual([]);
    // Another red check is repaired, and a gap that A2 would prove is proven otherwise.
    const more = failed(covered({ ...all, G2: false }, { history }), [
      ...["A1", "A2", "final"],
    ]);
    const only = { ...more, history: [{ ...more.history[0], checks: ["A2"] }] };
    expect(choose(only)).toMatchObject({
      option: "fix",
      open: ["check A1", "check final", "G2"],
    });
    const proof = (excused: string[]) =>
      fixPhase(
        plan,
        "P2",
        { failing: [], gaps: more.gaps },
        commands,
        spec,
        new Set(),
        new Set(excused.map((id) => `check ${id}`)),
      ).acceptance.map((c) => c.id);
    expect(proof([])).toEqual(["P3-A2"]);
    expect(proof(["A2"])).toEqual(["P3-final"]);
    expect(proof(["A2", "final"])).toEqual(["P3-A1"]);
    expect(proof(["A1", "A2", "final"])).toEqual([]);
  });
  /** An entry that no new commit can put right, as an inspector says it. */
  const past = (briefId: string, evidence: string) => ({
    ...{ briefId, met: false, evidence, by: "reading" as const },
    remedy: "none" as const,
  });
  it("has no fix phase for what was done while building, and leaves it to the user", () => {
    // Two builds, as their inspectors judged them but for the answer that is
    // new: too many captures, a gate left out before a commit, a tool started.
    const captures =
      "No test pins an image and no capture was committed. But two phases took more captures than the few that were allowed. Recording the excess afterwards does not undo it.";
    const chronology =
      "The gate had to pass before each commit. It failed before one of them, and only parts of it ran after the repair.";
    const started =
      "Nothing that ships depends on the generator. But no phase was to run it, and one started it twice by accident.";
    const history = [
      { ids: ["R2"], problem: "the gate had not passed", commits: [SHA] },
    ];
    const cases: Array<[Assessment, string]> = [
      [
        covered(
          { ...all, R2: true },
          {
            history,
            coverage: [
              ...covered({ R1: true, G1: true, G2: true }).coverage,
              past("C1", captures),
              past("R2", chronology),
            ],
          },
        ),
        `${REWRITE}, and no new commit can undo what is past or meet what cannot be met`,
      ],
      [
        covered(all, {
          coverage: [
            ...covered({ R1: true, R2: true, G1: true, G2: true }).coverage,
            past("C1", started),
          ],
        }),
        "no new commit can undo what is past or meet what cannot be met",
      ],
    ];
    for (const [assessment, reason] of cases) {
      const failure = failed(assessment);
      expect(failureLine(failure)).toContain("C1 unmet (Write no other file)");
      expect(choose(failure)).toEqual({ option: "unverified", reason });
    }
    // What it was before: a fix phase for the one that is in no commit.
    const older = cases[1][0].coverage.map(({ remedy: _, ...c }) => c);
    expect(choose(failed({ ...cases[1][0], coverage: older }))).toMatchObject({
      option: "fix",
      open: ["C1"],
    });
  });
  it("takes a blocker that no new commit can put right for no repair, and the defect beside it for one", () => {
    const blocker = (remedy?: "none") => ({
      ...{ briefId: "D1", problem: "x", by: "reading" as const },
      ...(remedy ? { remedy } : {}),
    });
    const judge = (...blockers: Assessment["blockers"]) =>
      failed(covered(all, { blockers }));
    expect(choose(judge(blocker("none")))).toMatchObject({
      option: "unverified",
    });
    expect(failureLine(judge(blocker("none")))).toBe("D1: x");
    expect(choose(judge(blocker("none"), blocker()))).toMatchObject({
      option: "fix",
      open: ["D1"],
    });
  });
  it("repairs an entry all the same while a check is red that proves it", () => {
    const said = covered(all, {
      coverage: [
        ...covered({ R1: true, R2: true, G1: true, C1: true }).coverage,
        past("G2", "it cannot be met"),
      ],
    });
    const judge = (ids: string[], more: Partial<Assessment> = {}, of = plan) =>
      verifyFailure(
        ids.map((id) => ({ id, ok: false, detail: "" })),
        { ...said, ...more },
        new Map(),
        spec,
        undefined,
        {
          proves: (entry, red, conflicts) =>
            provedRed(
              of,
              entry,
              commands.filter((c) => red.includes(c.id)),
              conflicts,
            ),
        },
      );
    const open = (failure: ReturnType<typeof judge>) => {
      const choice = choose(failure);
      return choice.option === "fix" ? choice.open : [];
    };
    // P2 realizes G2, and P1 does not.
    expect(open(judge(["A2"]))).toEqual(["check A2", "G2"]);
    expect(open(judge(["A1"]))).toEqual(["check A1"]);
    // One that says nothing of the delivery proves nothing, nor one that the
    // commits alone fail.
    const evidence = "no display";
    expect(
      open(
        judge(["A2"], {
          excused: [{ check: "A2", cause: "machine", evidence }],
        }),
      ),
    ).toEqual([]);
    const history = [{ ...trailer(["outcome"], SHA), checks: ["A2"] }];
    expect(open(judge(["A2"], { history }))).toEqual([]);
    // Nor one that nobody could make pass without picking a side: G2 is of the
    // same phase as what is in dispute, and the plan's end has a green check.
    const conflicts = [{ ids: ["R2", "D1"], why: "they demand opposites" }];
    const torn = judge(["A2"], { conflicts });
    expect(torn.gaps).toMatchObject([{ id: "G2", beyond: true }]);
    expect(choose(torn).option).toBe("unverified");
    // A requirement whose phases have no command left is proven by the plan's end.
    const bare = {
      ...plan,
      phases: plan.phases.map((p) => ({ ...p, acceptance: [] })),
    };
    const coverage = [
      ...covered({ R1: true, G1: true, G2: true, C1: true }).coverage,
      past("R2", "it cannot be met"),
    ];
    const end = judge(["final"], { coverage }, bare);
    expect(end.gaps).toEqual([expect.not.objectContaining({ beyond: true })]);
    // And what is in dispute of another one is then the plan's end too.
    const r1 = [{ ids: ["R1", "D1"], why: "they demand opposites" }];
    expect(
      judge(["final"], { coverage, conflicts: r1 }, bare).gaps,
    ).toMatchObject([{ id: "R2", beyond: true }]);
    expect(judge(["final"], { coverage }).gaps).toMatchObject([
      { id: "R2", beyond: true },
    ]);
  });
  it("cites nothing in a fix phase that only the commits break, and proves it all the same", () => {
    const history = [trailer(["R1", "D1", "G1"], SHA)];
    const failure = failed(
      only(["R1", "G1"], covered({ ...all, R2: false }, { history })),
    );
    const phases = plan.phases.map((p) =>
      p.id === "P2"
        ? { ...p, requirements: ["R1", "R2"], decisions: ["D1", "D3"] }
        : p,
    );
    const fix = fixPhase(
      { ...plan, phases },
      "P2",
      { failing: [], gaps: failure.gaps.filter((g) => !g.beyond) },
      commands,
      { requirements, design },
      disputedItems(failure, { ...plan, phases }, []),
      beyondCommits(failure),
    );
    expect(fix).toMatchObject({
      title: "Fix R2 after P2",
      requirements: ["R2"],
      decisions: ["D3"],
      design: ["G2"],
      acceptance: [{ id: "P3-A2" }],
    });
    expect(fix.goal).not.toContain("trailer");
  });
  it("takes from a second inspection what the commits break of what it was asked for", () => {
    const { C1: _c, G2: _g, ...judged } = all;
    const first = covered(judged, { history: [trailer(["C1"], "a1")] });
    const rest = only(
      ["C1"],
      covered(
        { C1: false, G2: true },
        {
          history: [
            trailer(["C1"], "a1"),
            { ...trailer(["C1"], "b2"), checks: ["A1"] },
            trailer(["C1", "R1"], "c3"),
            trailer(["R1"], "d4"),
          ],
        },
      ),
    );
    const whole = withRest(first, rest, ["C1", "G2"]);
    expect(whole.history.map((h) => [h.ids, h.commits])).toEqual([
      [["C1"], ["a1"]],
      [["C1"], ["b2"]],
      [["C1"], ["c3"]],
    ]);
    expect(failed(whole).gaps).toMatchObject([{ id: "C1", beyond: true }]);
    // It excuses no check that the first one did not.
    expect(failed(whole, ["A1"]).history.flatMap((h) => h.checks)).toEqual([]);
  });
  it("takes nothing that was said of an entry whose text was lost", () => {
    const said = covered(all, {
      history: [trailer(["C1"], "a1"), trailer(["C1", "R1"], "b2")],
      blockers: [{ briefId: "C1", problem: "x", by: "reading" }],
      differences: [difference("C1")],
      conflicts: [{ ids: ["C1", "D1"], why: "x" }],
    });
    const lost = {
      ...said,
      coverage: said.coverage.map((c) =>
        c.briefId === "C1" ? { ...c, met: false, unread: true } : c,
      ),
    };
    const { C1: _, ...read } = all;
    expect(withoutUnread(lost)).toEqual(
      covered(read, { history: [trailer(["R1"], "b2")] }),
    );
    // A check that is red for such a fault is in no fix phase all the same.
    const linted = { ...trailer(["C1"], "a1"), checks: ["A2"] };
    expect(
      choose(failed(withoutUnread({ ...lost, history: [linted] }), ["A2"])),
    ).toMatchObject({ option: "unverified" });
    expect(withoutUnread(said)).toEqual(said);
  });
  it("takes whatever else was judged and is not met for a gap", () => {
    const failure = failed(covered({ ...all, D2: false, D1: true }));
    expect(failure.gaps).toEqual([
      { id: "D2", text: "D2 unmet", why: "saw D2" },
    ]);
    expect(failureLine(failure)).toBe("D2 unmet");
  });
  it("takes a difference for minor only where the entry is met, and nothing else is open about it", () => {
    const minor = (assessment: Assessment) =>
      minorDifferences(assessment, failed(assessment)).map((d) => d.id);
    const said = { differences: [difference("R2"), difference("G1")] };
    const met = covered(all, said);
    expect(failureLine(failed(met))).toBe("");
    expect(minorDifferences(met, failed(met))[0]).toEqual({
      id: "R2",
      difference: "R2 names assertName, the test calls assertExactName",
      why: "it checks the same and more",
    });
    expect(minor(met)).toEqual(["R2", "G1"]);
    // Whatever is said to be lost, what is not met is a gap.
    const unmet = covered({ ...all, R2: false }, said);
    expect(failureLine(failed(unmet))).toBe("R2 unmet");
    expect(minor(unmet)).toEqual(["G1"]);
    // So is what was not judged, or what a blocker or a conflict is about.
    const { R2: _, ...unjudged } = all;
    expect(failureLine(failed(covered(unjudged, said)))).toBe("not judged: R2");
    expect(minor(covered(unjudged, said))).toEqual(["G1"]);
    const blocked = {
      ...said,
      blockers: [{ briefId: "R2", problem: "x", by: "reading" as const }],
    };
    expect(minor(covered(all, blocked))).toEqual(["G1"]);
    const torn = { ...said, conflicts: [{ ids: ["G1", "D1"], why: "x" }] };
    expect(minor(covered(all, torn))).toEqual(["R2"]);
    const broken = { ...said, history: [trailer(["G1"], SHA)] };
    expect(minor(covered(all, broken))).toEqual(["R2"]);
    // A constraint is an entry as the others are.
    expect(minor(covered(all, { differences: [difference("C1")] }))).toEqual([
      "C1",
    ]);
    // One that names nothing of the spec that is judged excuses nothing.
    const stray = covered(all, { differences: [difference("D1")] });
    expect(failed(stray).gaps.map((g) => g.id)).toEqual(["D1"]);
    expect(minor(stray)).toEqual([]);
    // And no difference makes a red check anything but red.
    expect(failureLine(failed(met, ["A2"]))).toBe("check A2");
  });

  const plan = installed([
    phase(1, { state: "done", commit: SHA, design: ["G1"] }),
    phase(2, { state: "done", commit: SHA, design: ["G1", "G2"] }),
  ]);
  const commands = [
    ...plan.phases.flatMap((p) => p.acceptance),
    ...plan.finalAcceptance,
  ];
  const red = (id: string) => ({
    failing: [{ id, ok: false, detail: "missing" }],
    gaps: [],
  });
  const none = { added: 0, tried: [] };
  const choose = (
    failure: ReturnType<typeof failed>,
    so: ReturnType<typeof fixesSoFar> = none,
    refusal: string | undefined = undefined,
  ) =>
    finalChoice(failure, disputedItems(failure, plan, []), so, () => refusal);
  it("takes a check for ended only by a phase of the plan that is done, and asks for it no more", () => {
    const [p1, p2] = plan.phases;
    const fix = phase(3, {
      state: "done",
      source: "verify",
      acceptance: [{ ...p1.acceptance[0], id: "P3-A1" }],
    });
    const [a1] = p1.acceptance;
    const known = [a1, ...p2.acceptance, ...plan.finalAcceptance];
    const by = (id: string, ids: string[], p: Partial<typeof p2> = {}) =>
      mayOutdate(
        installed([p1, { ...p2, ...p }, fix]),
        id,
        ids.map((id) => ({ ...(known.find((c) => c.id === id) ?? a1), id })),
      );
    // A fix phase asked for it only because it was red.
    expect(by("P2", ["lint", "A1", "P3-A1"])).toBe(true);
    // One that a planner gave the fix phase is its own, whoever else runs it.
    const own = { ...fix, acceptance: [{ ...a1, id: "proof" }] };
    expect(mayOutdate(installed([p1, p2, own]), "P2", [a1])).toBe(false);
    // So is one that keeps a copy's id and runs it in another way.
    const old = { ...a1, command: "make", args: ["old"] };
    const other = [
      { ...p1, acceptance: [old] },
      p2,
      {
        ...fix,
        acceptance: [
          { ...old, id: "P3-A1", command: "bash", args: ["-c", "make old"] },
        ],
      },
    ];
    expect(mayOutdate(installed(other), "P2", [old])).toBe(false);
    // Asked for by the phase itself, a later one or the plan's end.
    expect(by("P2", ["A2"])).toBe(false);
    expect(by("P1", ["A2"])).toBe(false);
    expect(by("P2", ["A1", "final"])).toBe(false);
    // Unless that one was dropped since.
    const later = phase(4, {
      state: "done",
      acceptance: [{ ...a1, id: "A4" }],
    });
    const with4 = (dropped?: string) =>
      installed([p1, p2, { ...later, ...(dropped ? { dropped } : {}) }]);
    expect(mayOutdate(with4(), "P2", [a1])).toBe(false);
    expect(mayOutdate(with4("D2"), "P2", [a1])).toBe(true);
    // Nor does a fix phase's copy of what only a dropped phase asked for.
    const twin = { ...a1, id: "A5" };
    const shared = installed([
      { ...p1, state: "done", dropped: "D2" },
      phase(5, { state: "done", acceptance: [twin] }),
      p2,
      { ...fix, id: "P6", acceptance: [{ ...a1, id: "P6-A1" }] },
    ]);
    expect(mayOutdate(shared, "P2", [twin])).toBe(true);
    // Neither the user's order, nor done, nor there any more.
    expect(by("P3", ["A1"])).toBe(false);
    expect(by("P9", ["A1"])).toBe(false);
    expect(by("P2", ["A1"], { state: "pending" })).toBe(false);
    expect(by("P2", ["A1"], { dropped: "D2" })).toBe(false);
  });
  it("has a phase that the user adds ask for no check under the id of one that ended", () => {
    const legacy = {
      id: "legacy",
      command: "bash",
      args: ["-c", "make old"],
      timeout: 1000,
    };
    const [p1, p2] = plan.phases;
    const ended = {
      ...p1,
      retires: [{ check: "legacy", why: "It goes", ran: ranOf(legacy) }],
    };
    const records = {
      objective: objective({}),
      decisions: [decision()],
      plan: installed([ended, { ...p2, state: "pending", commit: undefined }]),
    };
    const back = (id: string) =>
      adHocRefusal(
        records,
        { ...notesPhase(), acceptance: [{ ...legacy, id }] },
        new Set(),
        [],
      );
    expect(back("legacy")).toContain("P3 asks for legacy, which P1 ended");
    expect(back("restored") ?? "").not.toContain("ended");
  });
  it("runs nothing that a later phase retired, a fix phase's copy included", () => {
    const [p1, p2] = plan.phases;
    const [a1] = p1.acceptance;
    const fix = phase(3, {
      state: "done",
      source: "verify",
      acceptance: [{ ...a1, id: "P3-A1" }],
    });
    const ends = (...ids: string[]) =>
      ids.map((check) => ({ check, why: "It goes", ran: ranOf(a1) }));
    const last = (over: Partial<typeof p2>) => phase(4, over);
    const ids = (over: Partial<typeof p2>, more: (typeof p2)[] = []) =>
      finalCommands(
        { checks: [], finalChecks: [] },
        installed([p1, p2, fix, last(over), ...more]),
      ).map((c) => c.id);
    const retires = ends("A1", "P3-A1");
    expect(ids({ retires })).toEqual(["A1", "A2", "final"]);
    const done = { state: "done" as const, commit: SHA, retires };
    expect(ids(done)).toEqual(["A2", "A4", "final"]);
    // Wherever a later plan puts the phase that ends them.
    const [first, ...rest] = [last(done), p1, p2, fix];
    expect(
      finalCommands(
        { checks: [], finalChecks: [] },
        installed([first, ...rest]),
      ).map((c) => c.id),
    ).toEqual(["A4", "A2", "final"]);
    // A phase that is built again may have another command under the id.
    const anew = { ...p1, acceptance: [{ ...a1, args: ["-f", "new"] }] };
    expect(
      finalCommands(
        { checks: [], finalChecks: [] },
        installed([anew, p2, last(done)]),
      ).map((c) => c.id),
    ).toEqual(["A1", "A2", "A4", "final"]);
    // What was dropped ends nothing, and work that comes back is checked again.
    expect(ids({ ...done, dropped: "D2" })).toEqual(["A1", "A2", "final"]);
    const back = phase(5, {
      state: "done",
      commit: SHA,
      acceptance: [{ ...a1, id: "A5" }],
    });
    expect(ids(done, [back])).toEqual(["A2", "A4", "A5", "final"]);
  });
  it("runs, repairs and disputes nothing of a phase that was dropped", () => {
    const [p1, p2] = plan.phases;
    const command = (id: string, name: string) => ({
      ...p1.acceptance[0],
      id,
      args: ["-f", name],
    });
    // A fix phase that restored a check of each, and has one of its own.
    const p3 = phase(3, {
      state: "done",
      commit: SHA,
      source: "verify",
      acceptance: [
        command("P3-A1", "a.txt"),
        command("P3-A2", "b.txt"),
        command("P3-new", "c.txt"),
      ],
    });
    const with2 = (dropped?: string) =>
      installed([p1, { ...p2, ...(dropped ? { dropped } : {}) }, p3]);
    const ids = (dropped?: string, finalChecks: Command[] = []) =>
      finalCommands({ checks: [], finalChecks }, with2(dropped)).map(
        (c) => c.id,
      );
    expect(ids()).toEqual(["A1", "A2", "final", "P3-new"]);
    expect(ids("D2")).toEqual(["A1", "final", "P3-new"]);
    // What the repository checks with the same line runs for it.
    expect(ids("D2", [command("b", "b.txt")])).toEqual([
      "b",
      "A1",
      "final",
      "P3-new",
    ]);
    const torn = failed(
      covered(all, { conflicts: [{ ids: ["R2", "D9"], why: "x" }] }),
    );
    expect([...disputedItems(torn, with2(), [])]).toEqual([
      "R2",
      "D9",
      "check A2",
      "check P3-A2",
    ]);
    // None of the dropped one's: the plan's end is to prove R2 then.
    expect([...disputedItems(torn, with2("D2"), [])]).toEqual([
      "R2",
      "D9",
      "check final",
    ]);
    // By every id of the very same command: a check, and a fix phase's copy.
    const [a2] = p2.acceptance;
    const check = { ...a2, id: "b" };
    expect([...disputedItems(torn, with2(), [check])]).toEqual([
      "R2",
      "D9",
      "check b",
      "check A2",
      "check P3-A2",
    ]);
    // G2 was P2's alone: what proves it now are the plan's final commands.
    const gone = with2("D2");
    const fix = fixPhase(
      gone,
      "P3",
      { failing: [], gaps: [{ id: "G2", text: "G2 unmet" }] },
      finalCommands({ checks: [], finalChecks: [] }, gone),
      { requirements, design },
      new Set(),
    );
    expect(fix.acceptance.map((c) => c.id)).toEqual(["P4-final"]);
    expect(fix.requirements).toEqual([]);
    // Nor by one that a conflict disputes, while another can prove it.
    const beside = fixPhase(
      with2(),
      "P3",
      { failing: [], gaps: [{ id: "outcome", text: "outcome: crashes" }] },
      finalCommands({ checks: [], finalChecks: [] }, with2()),
      { requirements, design },
      new Set(["R2", "check A2", "check final"]),
    );
    expect(beside.acceptance.map((c) => c.id)).toEqual(["P4-A1", "P4-P3-new"]);
  });
  it("tells a fix phase's copy by the id it was given, through copies of copies, from a check of its own", () => {
    const file = (id: string, name: string) => ({
      ...plan.phases[0].acceptance[0],
      id,
      args: ["-f", name],
    });
    const done = { state: "done", commit: SHA } as const;
    const fix = (n: number, acceptance: Command[]) =>
      phase(n, { ...done, source: "verify", acceptance });
    const long = `A${"x".repeat(98)}`;
    const of = (dropped: string[]) =>
      installed(
        [
          phase(1, { ...done, acceptance: [file("A1", "a.txt")] }),
          phase(2, {
            ...done,
            acceptance: [file("A2", "b.txt"), file(long, "long.txt")],
          }),
          fix(3, [
            file("P3-A2", "b.txt"),
            file(`P3-${long}`.slice(0, 100), "long.txt"),
            // Written into it as it was planned again: the same command.
            file("P3-mine", "b.txt"),
          ]),
          fix(4, [
            file("P4-P3-A2", "b.txt"),
            file("P4-P3-mine", "b.txt"),
            // Named as a copy, and another command.
            file("P4-A2", "d.txt"),
          ]),
        ].map((p) => (dropped.includes(p.id) ? { ...p, dropped: "D2" } : p)),
      );
    const counted = (dropped: string[], checks: Command[] = []) => {
      const now = of(dropped);
      return now.phases.map((p) =>
        countedAcceptance(now, p, checks).map((c) => c.id),
      );
    };
    expect(counted(["P2"])).toEqual([
      ["A1"],
      [],
      ["P3-mine"],
      ["P4-P3-mine", "P4-A2"],
    ]);
    // It runs, though the dropped phase had the same line.
    const run = finalCommands({ checks: [], finalChecks: [] }, of(["P2"]));
    expect(run.map((c) => c.id)).toEqual(["A1", "final", "P3-mine", "P4-A2"]);
    // A copy of a copy is of the first one, whatever became of that between.
    expect(counted(["P3"])[3]).toEqual(["P4-P3-A2", "P4-A2"]);
    // What the repository has under that id and line is asked for by it.
    expect(counted(["P2"], [file("A2", "b.txt")])[2]).toEqual([
      "P3-A2",
      "P3-mine",
    ]);
  });
  it("adds a fix phase for red checks and gaps alike", () => {
    const both = failed(covered({ ...all, R2: false, G1: false }), ["A1"]);
    expect(choose(both)).toEqual({
      option: "fix",
      open: ["check A1", "R2", "G1"],
      reason: "fix phase 1 of at most 2",
    });
    expect(choose(both, { added: 1, tried: ["R1"] })).toMatchObject({
      option: "fix",
      reason: "fix phase 2 of at most 2",
    });
  });
  it("adds none past two, none for what one was for already, and none that does not validate", () => {
    const gap = failed(covered({ ...all, R2: false }), ["A1"]);
    expect(choose(gap, { added: 2, tried: [] })).toEqual({
      option: "unverified",
      reason: "this build added its 2 fix phases already",
    });
    expect(choose(gap, { added: 1, tried: ["R2", "check A1"] })).toEqual({
      option: "unverified",
      reason:
        "a fix phase of this build was for check A1, R2 already, and did not resolve it",
    });
    // What is new may have one, without the rest.
    expect(choose(gap, { added: 1, tried: ["R2"] })).toMatchObject({
      option: "fix",
      open: ["check A1"],
    });
    expect(choose(gap, none, "D4 is open")).toEqual({
      option: "unverified",
      reason: "a fix phase does not validate: D4 is open",
    });
  });
  it("gives no fix phase what only another spec resolves", () => {
    const conflicts = [{ ids: ["G2", "D3"], why: "they demand opposites" }];
    const torn = covered({ ...all, G2: false }, { conflicts });
    expect(choose(failed(torn))).toEqual({
      option: "unverified",
      reason: "only a changed spec resolves what is open",
    });
    // P2 realizes G2: making its check pass could mean picking a side.
    expect(choose(failed(torn, ["A2"]))).toMatchObject({
      option: "unverified",
      reason: "only a changed spec resolves what is open",
    });
    // What is in no dispute is repaired.
    expect(choose(failed(torn, ["A1", "A2", "final"]))).toMatchObject({
      option: "fix",
      open: ["check A1", "check final"],
    });
  });
  it("cites and proves nothing in a fix phase that a conflict disputes", () => {
    const conflicts = [
      { ids: ["G2", "D3"], why: "they demand opposites" },
      { ids: ["R1", "C1"], why: "nothing can meet both" },
    ];
    const failure = failed(covered({ ...all, R2: false }, { conflicts }));
    const phases = plan.phases.map((p) =>
      p.id === "P2"
        ? { ...p, requirements: ["R1", "R2"], decisions: ["D1", "D3"] }
        : p,
    );
    const disputed = disputedItems(failure, { ...plan, phases }, []);
    const fix = fixPhase(
      { ...plan, phases },
      "P2",
      { failing: [], gaps: failure.gaps },
      commands,
      { requirements, design },
      disputed,
    );
    expect(fix).toMatchObject({
      title: "Fix R2 after P2",
      requirements: ["R2"],
      decisions: ["D1"],
      design: ["G1"],
      acceptance: [{ id: "P3-final" }],
    });
    expect(fix.goal).toContain("what the spec says in G2, D3, R1, C1: leave");
  });
  it("says every gap in the goal of the fix phase, however much the checks wrote", () => {
    const ids = Array.from({ length: 9 }, (_, n) => `check-${n}`);
    const gaps = ["R1", "R2", "outcome"].map((id) => ({
      id,
      text: `${id}: ${"x".repeat(200)} ends ${id}`,
    }));
    const { goal } = fixPhase(
      plan,
      "P2",
      {
        failing: ids.map((id) => ({ id, ok: false, detail: "y".repeat(400) })),
        gaps,
      },
      commands,
      { requirements, design },
      new Set(),
    );
    for (const { text } of gaps) expect(goal).toContain(text);
    expect(goal).toContain("check-0: yyy");
    expect(goal.length).toBeLessThanOrEqual(2000);
  });
  it("says a gap whole in the goal of the fix phase, with what is missing at the end of what the verifier saw", () => {
    const short = "the totals row is never written when the list is empty";
    const gap = {
      id: "R1",
      text: "R1 unmet",
      why: `${"The export writes a header and one row per entry. ".repeat(12)}Missing: ${short}.`,
    };
    expect(gap.why.length).toBeGreaterThan(600);
    const spec = { requirements, design };
    const alone = fixPhase(
      plan,
      "P2",
      { failing: [], gaps: [gap] },
      commands,
      spec,
      new Set(),
    );
    expect(alone.goal).toContain(`R1 unmet: ${gap.why}`);
    expect(alone.goal.endsWith(`Missing: ${short}.`)).toBe(true);
    // Beside many red checks it is their output that gives way.
    const ids = Array.from({ length: 9 }, (_, n) => `check-${n}`);
    const failing = ids.map((id) => ({
      id,
      ok: false,
      detail: "y".repeat(400),
    }));
    const beside = fixPhase(
      plan,
      "P2",
      { failing, gaps: [gap] },
      commands,
      spec,
      new Set(),
    );
    expect(beside.goal).toContain(`R1 unmet: ${gap.why}`);
    expect(beside.goal).toContain(`regressions: ${ids.join(", ")} failed`);
    expect(beside.goal).toContain("check-0: yyy");
    expect(beside.goal).not.toContain("check-8: ");
    expect(beside.goal.length).toBeLessThanOrEqual(2000);
    // Gaps that leave the checks' output no room are whole all the same.
    const many = ["R1", "R2", "outcome"].map((id) => ({ ...gap, id }));
    const full = fixPhase(
      plan,
      "P2",
      { failing, gaps: many },
      commands,
      spec,
      new Set(),
    );
    expect(full.goal.split(`R1 unmet: ${gap.why}`)).toHaveLength(4);
    expect(full.goal).toContain(`regressions: ${ids.join(", ")} failed`);
    expect(full.goal).not.toContain("yyy");
    // Nothing refuses the phase for its length.
    const records = {
      objective: objective({
        design: design.map((g) => ({ ...g, text: "x" })),
      }),
      decisions: [decision()],
      plan,
    };
    expect(
      adHocRefusal(records, full, new Set(), [], "verify"),
    ).toBeUndefined();
  });
  it("hands on a gap whole, however long, and says where the checks' output is left out", () => {
    const why = `${"saw ".repeat(700)}the end of it`;
    const { goal } = fixPhase(
      plan,
      "P2",
      {
        failing: [{ id: "check-0", ok: false, detail: "y".repeat(400) }],
        gaps: [{ id: "R1", text: "R1 unmet", why }],
      },
      commands,
      { requirements, design },
      new Set(),
    );
    expect(goal).toContain(`R1 unmet: ${why}`);
    expect(goal).not.toContain("yyy");
    expect(
      goal.endsWith("What the checks wrote is left out here: run them."),
    ).toBe(true);
  });
  it("counts the fix phases since the user started the build, and what those it built were for", () => {
    const start = { type: "executor-started", data: {} };
    const added = (id: string, open: string[], source = "verify") => ({
      type: "phase-added",
      data: { id, source, open },
    });
    const done = (id: string) => ({ type: "phase", data: { id, to: "done" } });
    const first = [start, added("P3", ["R2"]), done("P3"), added("P4", ["G1"])];
    expect(fixesSoFar(first)).toEqual({ added: 2, tried: ["R2"] });
    // The next build finds P4 pending: its own two are to come, and P4's work is its own.
    expect(fixesSoFar([...first, start])).toEqual(none);
    expect(fixesSoFar([...first, start, done("P4")])).toEqual({
      added: 0,
      tried: ["G1"],
    });
    expect(fixesSoFar([start, added("P3", [], "loop"), done("P3")])).toEqual(
      none,
    );
  });

  /** No conflict disputes anything. */
  const calm = new Set<string>();
  it("carries the design points of the phases whose checks regressed into the fix phase, those the spec still has", () => {
    const spec = { requirements, design };
    expect(
      fixPhase(plan, "P2", red("A2"), commands, spec, calm).design,
    ).toEqual(["G1", "G2"]);
    expect(
      fixPhase(plan, "P2", red("A1"), commands, spec, calm).design,
    ).toEqual(["G1"]);
    // G2 was removed from the spec since: it binds nothing, and a fix
    // phase citing it would not validate.
    const live = [{ id: "G1", title: "Own name", text: "x" }];
    const records = {
      objective: objective({ design: live }),
      decisions: [decision()],
      plan,
    };
    const fix = fixPhase(
      plan,
      "P2",
      red("A2"),
      commands,
      records.objective,
      calm,
    );
    expect(fix.design).toEqual(["G1"]);
    expect(adHocRefusal(records, fix, new Set(), [], "verify")).toBeUndefined();
    expect(
      adHocRefusal(
        records,
        { ...fix, design: ["G1", "G2"] },
        new Set(),
        [],
        "verify",
      ),
    ).toContain("cites unknown design point G2");
  });
  it("has a fix phase for a gap cite it, and pass what the phases that realize it had to", () => {
    const spec = { requirements, design };
    const gap = (id: string, why?: string) => ({
      failing: [],
      gaps: [{ id, text: `${id} unmet`, ...(why ? { why } : {}) }],
    });
    const fix = fixPhase(
      plan,
      "P2",
      gap("G2", "b.txt ends in CRLF"),
      commands,
      spec,
      calm,
    );
    expect(fix).toMatchObject({
      title: "Fix G2 after P2",
      design: ["G1", "G2"],
    });
    expect(fix.acceptance.map((c) => c.id)).toEqual(["P3-A2"]);
    expect(fix.goal).toContain("G2 unmet: b.txt ends in CRLF");
    // No phase realizes a constraint: the plan's final commands stand in.
    const constraint = fixPhase(plan, "P2", gap("C1"), commands, spec, calm);
    expect(constraint.acceptance.map((c) => c.id)).toEqual(["P3-final"]);
    expect(constraint.requirements).toEqual([]);
  });
});

describe("firstLimit", () => {
  it("takes the phase that a build comes to first, whatever its number", () => {
    const plan = { phases: [phase(1), phase(3), phase(2)] };
    expect(firstLimit(plan, ["P2", "P3"])).toBe("P3");
    expect(firstLimit(plan, [])).toBeUndefined();
    // The one in progress goes before what the plan has first.
    plan.phases[2] = phase(2, { state: "active" });
    expect(firstLimit(plan, ["P3", "P2"])).toBe("P2");
    // One of another plan bounds nothing here, and alone it is refused.
    expect(firstLimit(plan, ["P9", "P3"])).toBe("P3");
    expect(firstLimit(plan, ["P9"])).toBe("P9");
    expect(firstLimit(undefined, ["P2", "P1"])).toBe("P2");
  });
});

describe("parseLoop", () => {
  it("takes --until and leaves the rest as instructions", () => {
    expect(parseLoop([])).toEqual({ instructions: "" });
    expect(parseLoop(["--until", "P4", "add", "a", "note"])).toEqual({
      until: "P4",
      instructions: "add a note",
    });
    expect(() => parseLoop(["--until"])).toThrow("phase id");
    expect(() => parseLoop(["--until", "4"])).toThrow("phase id");
  });
});

describe("loop choice and refusals", () => {
  const records = (phases = [phase(1), phase(2)]) => ({
    objective: objective(),
    decisions: [decision()],
    plan: installed(phases),
  });
  it("picks the interrupted phase first, else the first pending one whose dependencies are done", () => {
    expect(nextPhase(installed([phase(1), phase(2)]))?.id).toBe("P1");
    expect(
      nextPhase(
        installed([
          phase(1),
          phase(2, { state: "active", executor: { kind: "loop" } }),
        ]),
      )?.id,
    ).toBe("P2");
    // A blocked phase holds those that depend on it, directly or not, and no
    // other.
    const blocked = phase(1, { state: "blocked", blockedOn: "D1" });
    const held = [
      blocked,
      phase(2, { dependencies: ["P1"] }),
      phase(3, { dependencies: ["P2"] }),
    ];
    expect(nextPhase(installed(held))).toBeUndefined();
    expect(waitingFor(installed([...held, phase(4)]), "P1")).toEqual([
      "P2",
      "P3",
    ]);
    expect(nextPhase(installed([...held, phase(4)]))?.id).toBe("P4");
    // Nothing past where the build stops.
    expect(nextPhase(installed([...held, phase(4)]), "P3")).toBeUndefined();
    expect(nextPhase(installed([...held, phase(4)]), "P4")?.id).toBe("P4");
    expect(
      nextPhase(
        installed([
          blocked,
          phase(2, { state: "active", executor: { kind: "loop" } }),
          phase(3),
        ]),
      )?.id,
    ).toBe("P2");
  });
  it("starts nothing for an objective with no outcome", () => {
    expect(
      loopRefusal({ ...records(), objective: objective({ outcome: " " }) }),
    ).toBe(
      "The objective has no outcome: write it in the discussion before building",
    );
  });
  it("starts no pending phase whose cited design changed or was removed since it was planned", () => {
    const planned = records([
      phase(1, { state: "done", commit: SHA, design: ["G1"] }),
      phase(2, { design: ["G1"] }),
    ]);
    expect(loopRefusal(planned)).toBeUndefined();
    const reworded = {
      ...planned,
      objective: objective({
        design: [{ id: "G1", title: "Own name", text: "Reworded" }],
      }),
    };
    expect(loopRefusal(reworded)).toBe(
      "G1 changed under P2: the phase was planned for the design as it read then, so it does not start. /obj start plans it again",
    );
    expect(
      loopRefusal({ ...planned, objective: objective({ design: [] }) }),
    ).toBe(
      "G1 removed under P2: the phase was planned for the design as it read then, so it does not start. /obj start plans it again",
    );
    // An ad-hoc phase is planned now and goes first.
    expect(loopRefusal(reworded, { adHoc: true })).toBeUndefined();
    // Only the phase about to start stops the loop: a done one never does,
    // and a later one stops it when its turn comes.
    const later = {
      ...reworded,
      plan: installed([phase(1), phase(2, { design: ["G1"] })]),
    };
    expect(loopRefusal(later)).toBeUndefined();
    expect(staleStop(later.plan, later.objective.design)).toBeUndefined();
    expect(
      loopRefusal({
        ...reworded,
        plan: installed([
          phase(1, { state: "done", commit: SHA, design: ["G1"] }),
        ]),
      }),
    ).toBe("Every phase is done; nothing to run");
  });
  it("starts what does not wait for a blocked phase, and says what does once nothing else is left", () => {
    const open = decision({ id: "D2", state: "open", question: "Tabs?" });
    const held = [
      phase(1, { state: "blocked", blockedOn: "D2" }),
      phase(2, { dependencies: ["P1"] }),
      phase(3),
    ];
    const waits = { ...records(held), decisions: [decision(), open] };
    expect(loopRefusal(waits)).toBeUndefined();
    expect(loopRefusal(waits, { until: "P3" })).toBeUndefined();
    expect(loopRefusal(waits, { adHoc: true })).toBeUndefined();
    const refusal =
      "P1 is blocked on D2, and P2 waits for it: Tabs?\nDecide D2 in the discussion, then /obj start goes on with P1";
    expect(loopRefusal(waits, { until: "P2" })).toBe(refusal);
    // The same of a plan that is not installed yet, before it is approved.
    const { decisions } = waits;
    // Made anew once D2 is decided: nothing goes on with its P1.
    const anew =
      "P1 is blocked on D2, and P2 waits for it: Tabs?\nDecide D2 in the discussion, then /obj start plans again";
    expect(untilRefusal({ phases: held }, decisions, "P2")?.message).toBe(anew);
    expect(untilRefusal({ phases: held }, decisions, "P3")).toBeUndefined();
    expect(
      untilRefusal({ phases: held }, decisions, undefined),
    ).toBeUndefined();
    expect(
      untilRefusal({ phases: held.slice(0, 2) }, decisions, undefined)?.message,
    ).toBe(anew);
    expect(
      untilRefusal({ phases: [phase(1, { state: "done" })] }, [], "P1")
        ?.message,
    ).toBe("P1 is already done");
    expect(loopRefusal({ ...waits, plan: installed(held.slice(0, 2)) })).toBe(
      refusal,
    );
    // Decided, but not retried as it is: a new plan comes first, whatever
    // else could be built.
    expect(
      loopRefusal({
        ...waits,
        decisions: [decision(), { ...open, state: "decided", decision: "LF" }],
      }),
    ).toBe("P1 is blocked on D2, which is decided. /obj start plans it again");
    expect(
      loopRefusal({
        ...waits,
        decisions: [
          ...[decision(), open],
          decision({ id: "D3", state: "open", question: "LF?" }),
        ],
        plan: installed([
          ...held.slice(0, 2),
          phase(4, { state: "blocked", blockedOn: "D3" }),
          phase(5, { dependencies: ["P2", "P4"] }),
        ]),
      }),
    ).toBe(
      [
        "P1 is blocked on D2, and P2, P5 wait for it: Tabs?",
        "P4 is blocked on D3, and P5 waits for it: LF?",
        "Decide D2, D3 in the discussion, then /obj start goes on with P1, P4",
      ].join("\n"),
    );
    // One in progress would go on first, past where the build is to stop.
    const beyond = {
      ...waits,
      plan: installed([
        ...held.slice(0, 2),
        phase(3, { state: "active", executor: { kind: "loop" } }),
      ]),
    };
    expect(loopRefusal(beyond, { until: "P2" })).toBe(
      "P3 is in progress and comes after P2: /obj start --until P3, or without --until, goes on with it first",
    );
    expect(loopRefusal(beyond, { until: "P3" })).toBeUndefined();
    const dropped = [
      phase(1, { state: "done", commit: SHA, dropped: "D9" }),
      phase(2),
    ];
    expect(untilRefusal({ phases: dropped }, [], "P1")?.message).toBe(
      "P1 was dropped by D9",
    );
    // An interrupted phase resumes, but no ad-hoc phase joins it.
    const resuming = {
      ...waits,
      plan: installed([
        held[0],
        phase(2, { state: "active", executor: { kind: "loop" } }),
        phase(3),
      ]),
    };
    expect(loopRefusal(resuming)).toBeUndefined();
    expect(
      loopRefusal(
        {
          ...waits,
          decisions: [],
          plan: installed([
            phase(1, { state: "active", executor: { kind: "loop" } }),
            phase(2),
          ]),
        },
        { adHoc: true },
      ),
    ).toBe(
      "P1 is being built: resume it with /obj start and let it finish before an ad-hoc phase",
    );
    expect(loopRefusal(resuming, { adHoc: true })).toMatch(
      /^P2 is being built/,
    );
  });
  it("refuses what cannot run, and says why", () => {
    expect(loopRefusal(records())).toBeUndefined();
    expect(loopRefusal({ ...records(), plan: undefined })).toMatch(
      /No plan is installed/,
    );
    expect(
      loopRefusal({
        ...records(),
        decisions: [decision(), decision({ id: "D2", state: "open" })],
      }),
    ).toMatch(/Decision D2 is open/);
    expect(loopRefusal(records(), { until: "P9" })).toBe(
      "No phase P9 in the plan",
    );
    const sha = "c".repeat(40);
    expect(
      loopRefusal(records([phase(1, { state: "done", commit: sha })]), {
        until: "P1",
      }),
    ).toBe("P1 is already done");
    expect(
      loopRefusal(records([phase(1, { state: "done", commit: sha })])),
    ).toBe("Every phase is done; nothing to run");
    expect(
      loopRefusal(records([phase(1, { state: "done", commit: sha })]), {
        finalPending: true,
      }),
    ).toBeUndefined();
  });
});

describe("what a stop offers", () => {
  const stop = (over: Partial<StopPoint> = {}): StopPoint => ({
    id: "round-1",
    round: 1,
    kind: "stall",
    reason: "r",
    findings: [high("F1"), high("F2")],
    ...over,
  });
  const check = (over: Partial<StopPoint> = {}) =>
    stop({ kind: "check", findings: [], ...over });
  const dispute = (round: number) =>
    stop({
      id: `decline-${round}-F1`,
      round,
      kind: "decline",
      findings: [high()],
      declined: { finding: "F1", reason: "It is right" },
    });
  /** Red: the project's lint and test, and the phase's own A1. */
  const red = (failing: string[], atBase: string[] = []) => ({
    failing,
    atBase: atBase.map((id) => ({ check: id, description: `${id} is old` })),
    own: failing.filter((id) => id === "A1"),
  });
  const last = { round: 4 };
  const stuck = { stuck: true } as const;

  it.each([
    ["a stall", stop(), red([]), "repair decline commit aside", "repair"],
    [
      "a stall with red checks",
      stop(),
      red(["lint"], ["lint"]),
      "repair decline baseline carry commit aside",
      "repair",
    ],
    ["the last review", stop(last), red([]), "commit aside", "commit"],
    [
      "the last review, and the phase's own check is red",
      stop(last),
      red(["A1"]),
      "commit aside",
      "commit",
    ],
    [
      "the last review, and a check of the project went red",
      stop(last),
      red(["A1", "lint"]),
      "commit aside",
      "aside",
    ],
    [
      "an amendment at the last review",
      stop({ kind: "amendment", ...last }),
      red([]),
      "commit aside",
      "commit",
    ],
    ["a red check", check(), red(["lint"]), "repair carry aside", "repair"],
    [
      "a red check of the project that no repair changed",
      check(stuck),
      red(["lint"]),
      "carry aside",
      "aside",
    ],
    [
      "one that is red at the base",
      check(stuck),
      red(["lint"], ["lint"]),
      "baseline carry aside",
      "baseline",
    ],
    [
      "one that is red at the base, and another",
      check(stuck),
      red(["lint", "test"], ["lint"]),
      "carry aside",
      "aside",
    ],
    [
      "findings beside checks that no repair changed",
      stop(stuck),
      red(["lint", "test"], ["lint"]),
      "carry commit aside",
      "aside",
    ],
    [
      "findings beside one that is red at the base",
      stop(stuck),
      red(["lint"], ["lint"]),
      "baseline carry commit aside",
      "commit",
    ],
    [
      "the same in the last round",
      check(last),
      red(["lint", "test"], ["lint"]),
      "carry aside",
      "aside",
    ],
    [
      "one that is red at the base, and the phase's own",
      check(last),
      red(["lint", "A1"], ["lint"]),
      "carry aside",
      "carry",
    ],
    ["the phase's own", check(last), red(["A1"]), "carry aside", "carry"],
    [
      // It is red at the base because the phase was not built there.
      "the phase's own, said to be red at the base",
      check(last),
      red(["A1"], ["A1"]),
      "baseline carry aside",
      "carry",
    ],
    ["a dispute", dispute(1), red([]), "fix agree aside", "fix"],
    [
      "a dispute before the last review",
      dispute(4),
      red([]),
      "fix agree aside",
      "agree",
    ],
    [
      "a refused commit",
      stop({ id: "hook-2", kind: "commit", findings: [] }),
      red([]),
      "repair aside",
      "repair",
    ],
    [
      "one refused in the last round",
      stop({ id: "hook-3", kind: "commit", findings: [], ...last }),
      red([]),
      "aside",
      "aside",
    ],
    [
      "a phase without a change",
      stop({ kind: "empty", findings: [] }),
      red(["lint"], ["lint"]),
      "repair aside",
      "repair",
    ],
    [
      "one that stays without",
      stop({ kind: "empty", findings: [], ...stuck }),
      red(["A1"]),
      "aside",
      "aside",
    ],
  ])("%s", (_what, at, offer, offered, fallback) => {
    const options = rulingOptions(at, offer);
    expect(options.map((o) => o.id).join(" ")).toBe(offered);
    expect(rulingFallback(at, offer).option).toBe(fallback);
    expect(options.flatMap((o) => o.needs ?? [])).toEqual(
      offered.includes("decline") ? ["F1", "F2"] : [],
    );
  });

  it("is ruled as the option chosen says, with its reason", () => {
    const offer = red(["lint", "test"], ["lint"]);
    const rules = (option: string, over = {}, at = stop()) =>
      rulingOf(at, offer, {
        option,
        reason: "why",
        behavior: false,
        by: "conversation",
        ...over,
      });
    expect(rules("repair")).toEqual({ kind: "continue" });
    expect(rules("decline", { finding: "F2" })).toEqual({
      kind: "decline",
      declines: [{ finding: "F2", reason: "why" }],
    });
    expect(rules("baseline")).toEqual({
      kind: "accept",
      accepted: [
        {
          check: "lint",
          scope: "objective",
          description: "lint is old",
          reason: "why",
        },
      ],
    });
    expect(rules("carry")).toEqual({
      kind: "accept",
      accepted: ["lint", "test"].map((id) => ({
        check: id,
        scope: "phase",
        reason: "why",
      })),
    });
    expect(rules("commit")).toEqual({ kind: "commit" });
    expect(rules("aside")).toEqual({ kind: "aside" });
    const settled = {
      kind: "decline",
      declines: [{ finding: "F1", reason: "why" }],
    };
    expect(rules("agree", {}, dispute(1))).toEqual(settled);
    // Nobody judged it.
    expect(rules("agree", { by: "default" }, dispute(4))).toEqual({
      ...settled,
      open: true,
    });
    expect(rules("fix", {}, dispute(1))).toEqual({
      kind: "fix",
      fixes: [{ finding: "F1", reason: "why" }],
    });
  });
});

describe("LoopExecutor", () => {
  it("builds the plan it was asked for, or none when another was installed meanwhile", async () => {
    const s = await setup(scripted().agent);
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(scripted().agent),
      preflight: async () => {},
      // As the worktree is set up, the user saves another plan.
      prepared: async () => {
        const { number } = saveProposal(s.repo, s.key, draft());
        installPlan(s.repo, s.key, number);
      },
    });
    await expect(executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "The plan changed meanwhile, so nothing was started",
    );
    expect(executor.active.size).toBe(0);
    expect(fs.existsSync(executorLock(s.repo, s.key))).toBe(false);
    expect(journalEvents(s.repo, s.key).map((e) => e.type)).not.toContain(
      "executor-started",
    );
  });

  it.each(["the worktree is set up", "its models are checked"])(
    "begins no build that was stopped while %s",
    async (when) => {
      const s = await setup(scripted().agent);
      const held = Promise.withResolvers<void>();
      const reached = vi.fn();
      const wait = () => {
        reached();
        return held.promise;
      };
      const setsUp = when === "the worktree is set up";
      const executor = new LoopExecutor(s.pi, {
        agent: scriptRunner(scripted().agent),
        preflight: setsUp ? async () => {} : wait,
        ...(setsUp ? { prepared: wait } : {}),
      });
      const started = executor.start(s.ctx, s.repo, s.key);
      const refused = expect(started).rejects.toThrow(
        "The build was stopped before it began",
      );
      await vi.waitFor(() => expect(reached).toHaveBeenCalled());
      await expect(executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
        "already starting",
      );
      expect(executor.cancel(s.key)).toBe(true);
      expect(executor.cancel(s.key)).toBe(false);
      // Neither may take its time over it: another may be started at once.
      await refused;
      expect(executor.starting.size + executor.active.size).toBe(0);
      expect(fs.existsSync(executorLock(s.repo, s.key))).toBe(false);
      expect(journalEvents(s.repo, s.key).map((e) => e.type)).not.toContain(
        "executor-started",
      );
      held.resolve();
    },
  );

  it("lets a stop win over the need for a plan, and an approved plan's build count as asked for since the answer", async () => {
    const s = await setup(scripted().agent);
    /** What was asked for, each time that changed. */
    const told: number[] = [];
    const executor: LoopExecutor = new LoopExecutor(s.pi, {
      agent: scriptRunner(scripted().agent),
      onStarting: () => told.push(executor.starting.size),
    });
    type Begin = (
      ctx: unknown,
      repo: unknown,
      key: string,
      options: unknown,
      asked: AbortController,
    ) => Promise<never>;
    const ends: ((error: Error) => void)[] = [];
    const begin = vi
      .spyOn(executor as unknown as { begin: Begin }, "begin")
      .mockImplementation(() => new Promise((_, reject) => ends.push(reject)));
    const first = executor.start(s.ctx, s.repo, s.key);
    first.catch(() => {});
    // An approval takes nobody's place by itself.
    await expect(
      executor.start(s.ctx, s.repo, s.key, { approval: "a" }),
    ).rejects.toThrow("already starting");
    executor.cancel(s.key);
    const second = executor.start(s.ctx, s.repo, s.key, {
      approval: "a",
      asked: executor.ask(s.key),
    });
    second.catch(() => {});
    const [old, approved] = begin.mock.calls.map((args) => args[4]);
    expect([old, approved].map((one) => one.signal.aborted)).toEqual([
      true,
      false,
    ]);
    // Nobody plans again for one that was stopped, whatever it came to.
    ends[0](new NeedsPlan("P1 is gone"));
    await expect(first).rejects.toThrow("stopped before it began");
    expect(executor.starting.get(s.key)).toBe(approved);
    ends[1](new NeedsPlan("P1 is gone"));
    await expect(second).rejects.toBeInstanceOf(NeedsPlan);
    expect(told).toEqual([1, 0, 1, 1, 0]);
  });

  it("begins no build while the objective is planned", async () => {
    const s = await setup(scripted().agent);
    const planning = acquireOwnership(planningLock(s.repo, s.key));
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "is being planned",
    );
    expect(fs.existsSync(executorLock(s.repo, s.key))).toBe(false);
    planning.release();
    const active = await s.executor.start(s.ctx, s.repo, s.key);
    expect((await active.done).done).toEqual(["P1", "P2"]);
  });

  it("binds one build approval to the plan, gate assignments and tip", async () => {
    const { agent, trace } = scripted();
    const s = await setup(agent, { plan: false });
    const outcome = await planApproved(
      {
        ctx: s.ctx,
        exec,
        repo: s.repo,
        scopes: new Set(),
        agent: async (r) =>
          (r.stage === "planner" ? draft() : { findings: [] }) as never,
      },
      s.key,
    );
    if (outcome.status !== "installed" || !outcome.approval)
      throw new Error("Missing approval");
    const launch = () =>
      s.executor.start(s.ctx, s.repo, s.key, { approval: outcome.approval });
    const file = checksFile(s.repo.root);
    const before = fs.readFileSync(file, "utf8");
    const updated = JSON.parse(before);
    updated.checks[1].gate = "phase";
    fs.writeFileSync(file, JSON.stringify(updated));
    await expect(launch()).rejects.toThrow(/stale/);
    fs.writeFileSync(file, before);
    const active = await launch();
    await expect(launch()).rejects.toThrow(/already running/);
    // Nor is one taken to go on once this one is over.
    expect(() => s.executor.ask(s.key)).toThrow(/already running/);
    expect((await active.done).done).toEqual(["P1", "P2"]);
    expect(trace).toEqual([
      "implement",
      "code-review",
      "implement",
      "code-review",
      "verify",
    ]);
    expect(
      journalEvents(s.repo, s.key).filter((e) => e.type === "executor-started"),
    ).toHaveLength(1);
    expect(git(s.worktree, "rev-list", "--count", "main..HEAD")).toBe("2");
    expect(loadRecords(s.repo, s.key).verification.last).toEqual({
      commit: git(s.worktree, "rev-parse", "HEAD"),
      passed: true,
    });
  });

  it.each(["review", "phase", "final"])(
    "resumes an exhausted %s step on invocation three",
    async (site) => {
      let count = 0;
      const outage = () => {
        if (++count < 3) throw new Error("provider unavailable");
      };
      const { agent, calls } = scripted({
        hook(request, context) {
          if (
            site === "review" &&
            request.stage === "code-review" &&
            context.item &&
            (context.item as { id: string }).id === "P1"
          )
            outage();
        },
      });
      const original = Runtime.prototype.commands;
      const spy = vi
        .spyOn(Runtime.prototype, "commands")
        .mockImplementation(async function (this: Runtime, ...args) {
          if (
            (site === "phase" && args[2] === "P1-checks-0") ||
            (site === "final" && args[2] === "final")
          )
            outage();
          return original.apply(this, args);
        });
      try {
        const s = await setup(agent);
        expect((await run(s)).outcome.reason).toContain("provider unavailable");
        expect(count).toBe(2);
        expect((await run(s, { resume: true })).outcome.reason).toContain(
          "final acceptance passed",
        );
        expect(count).toBe(3);
        expect(calls("implement")).toHaveLength(2);
        expect(git(s.worktree, "rev-list", "--count", "main..HEAD")).toBe("2");
      } finally {
        spy.mockRestore();
      }
    },
  );
  it("allows only two more calls on an explicit resume during a continuing failure", async () => {
    const { agent, calls } = scripted({
      hook(request) {
        if (request.stage === "code-review") throw new Error("offline");
      },
    });
    const s = await setup(agent);
    await run(s);
    await run(s);
    expect(calls("code-review")).toHaveLength(2);
    await run(s, { resume: true });
    await run(s);
    expect(calls("code-review")).toHaveLength(4);
    expect(calls("implement")).toHaveLength(1);
  });
  describe("while its provider is out of reach", () => {
    const lost = (kind: AgentOutage["kind"] = "certain") =>
      new AgentOutage("code-review agent failed: WebSocket", kind);
    const executor = (s: Setup, agent: StageScript, pause: Pause) =>
      new LoopExecutor(s.pi, {
        ...{ agent: scriptRunner(agent), pause },
        preflight: async () => {},
      });
    const journal = (s: Setup, type: string) =>
      events(latestAttempt(s.repo, s.key, "P1") ?? "").filter(
        (e) => e.type === type,
      );

    it("keeps the machine awake while it works, but not through the long waits of an outage", async () => {
      let asked = 0;
      const { agent } = scripted({
        hook(request) {
          // Seven outages in a row: the pauses grow to their longest.
          if (request.stage === "code-review" && ++asked <= 7) throw lost();
        },
      });
      const s = await setup(agent);
      const started: Array<{ args: string[]; kill: () => boolean }> = [];
      let running = 0;
      const keeper = new Awake({
        platform: "darwin",
        pid: 77,
        spawn: (command, args) => {
          running++;
          const child = {
            args: [command, ...args],
            kill: () => running-- > 0,
            once: () => child,
            unref: () => {},
          };
          started.push(child);
          return child as never;
        },
      });
      const waits: Array<[seconds: number, awake: number]> = [];
      const loop = await new LoopExecutor(s.pi, {
        ...{ agent: scriptRunner(agent), awake: keeper },
        pause: async (ms) => {
          waits.push([ms / 1000, running]);
        },
        preflight: async () => {},
      }).start(s.ctx, s.repo, s.key, { until: "P1" });
      // From the moment it runs.
      expect(running).toBe(1);
      expect(started[0]?.args).toEqual([
        "/usr/bin/caffeinate",
        "-i",
        "-w",
        "77",
      ]);
      expect((await loop.done).done).toEqual(["P1"]);
      expect(waits).toEqual([
        [15, 1],
        [30, 1],
        [60, 1],
        [120, 1],
        [240, 1],
        [300, 0],
        [300, 0],
      ]);
      // It worked again after each long wait, and its end lets go.
      expect(started).toHaveLength(3);
      expect(running).toBe(0);
    });

    it("waits longer each time and says so, for no attempt, and then allows as many as ever", async () => {
      let asked = 0;
      const { agent, calls } = scripted({
        hook(request) {
          if (request.stage !== "code-review") return;
          asked++;
          // Seven outages around the first failure of its own.
          if (asked === 3) throw new Error("no valid answer");
          if (asked <= 8) throw lost();
          throw new Error("no valid answer either");
        },
      });
      const s = await setup(agent);
      const waits: number[] = [];
      const said: unknown[] = [];
      const signatures = new Set<string>();
      const loop = await executor(s, agent, async (ms) => {
        waits.push(ms / 1000);
        said.push(buildOf(s.repo, s.key)?.outage);
        signatures.add(await liveDigest(exec, s.repo, s.key));
      }).start(s.ctx, s.repo, s.key);
      expect((await loop.done).reason).toContain("no valid answer either");
      expect(asked).toBe(9);
      expect(calls("implement")).toHaveLength(1);
      // The attempt after the failure waits anew.
      expect(waits).toEqual([15, 30, 15, 30, 60, 120, 240]);
      expect(said).toEqual(
        journal(s, "outage").map(({ data }) => {
          const { since, until } = data as Record<string, string>;
          return { since, until };
        }),
      );
      expect(
        new Set(said.map((o) => (o as { since: string }).since)).size,
      ).toBe(2);
      expect([...signatures].join()).toMatch(
        /running · waits for the connection to the provider since \d\d:\d\d, tries again at \d\d:\d\d/,
      );
      expect(journal(s, "step-retry").map((e) => e.data)).toEqual([
        expect.objectContaining({
          error: expect.stringContaining("no valid answer"),
        }),
      ]);
      expect(journal(s, "outage-over")).toHaveLength(2);
      // Nothing is said in the chat for a try.
      expect(s.notices().join()).not.toContain("WebSocket");
    });

    it("waits a few times only for what may last, outages between or not, and anew once the user grants it", async () => {
      let asked = 0;
      let mixed = true;
      const { agent } = scripted({
        hook(request) {
          if (request.stage !== "code-review") return;
          throw lost(++asked % 2 === 1 && mixed ? "certain" : "doubtful");
        },
      });
      const s = await setup(agent);
      let waits = 0;
      const build = async (resume: boolean) => {
        asked = 0;
        waits = 0;
        const loop = await executor(s, agent, async () => {
          waits++;
        }).start(s.ctx, s.repo, s.key, { resume });
        expect((await loop.done).reason).toContain("WebSocket");
      };
      await build(false);
      // Eight of each, and in both attempts one certain before the last.
      expect([waits, asked]).toEqual([18, 20]);
      expect(journal(s, "step-retry")).toHaveLength(1);
      mixed = false;
      await build(true);
      expect([waits, asked]).toEqual([8, 10]);
    });

    it("takes an outage of a whole night for a failure, however long each request took", async () => {
      let asked = 0;
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        const { agent } = scripted({
          hook(request) {
            if (request.stage !== "code-review") return;
            asked++;
            now += 31 * 60_000;
            throw lost();
          },
        });
        const s = await setup(agent);
        let loop: ActiveLoop | undefined;
        const build = async (pause: Pause) => {
          loop = await executor(s, agent, pause).start(s.ctx, s.repo, s.key);
          return (await loop.done).reason;
        };
        await build(async (_ms, signal) => {
          loop?.stop("now");
          signal.throwIfAborted();
        });
        const [first] = journal(s, "outage");
        expect(first.data).toMatchObject({ waits: 1 });
        // The night, but for its last waits.
        event(latestAttempt(s.repo, s.key, "P1") ?? "", "outage", {
          ...(first.data as object),
          waits: 147,
        });
        asked = 0;
        expect(await build(async () => {})).toContain("WebSocket");
        expect(
          journal(s, "outage").map((e) => (e.data as { waits: number }).waits),
        ).toEqual([1, 147, 148, 149, 150]);
        // The second attempt has no wait left.
        expect(asked).toBe(5);
      } finally {
        clock.mockRestore();
      }
    });

    it("goes on counting the waits for what may last after a stop", async () => {
      let asked = 0;
      const { agent } = scripted({
        hook(request) {
          if (request.stage !== "code-review") return;
          asked++;
          throw lost("doubtful");
        },
      });
      const s = await setup(agent);
      let waits = 0;
      let loop: ActiveLoop | undefined;
      const build = async () => {
        loop = await executor(s, agent, async (_ms, signal) => {
          if (++waits === 5) loop?.stop("now");
          signal.throwIfAborted();
        }).start(s.ctx, s.repo, s.key);
        return (await loop.done).reason;
      };
      expect(await build()).toContain("Stopped");
      expect(await build()).toContain("WebSocket");
      expect([waits, asked]).toEqual([8, 10]);
    });

    it("waits as often as ever once the user goes on, though a stop came in the last wait", async () => {
      const { agent } = scripted({
        hook(request) {
          if (request.stage === "code-review") throw lost("doubtful");
        },
      });
      const s = await setup(agent);
      let waits = 0;
      let loop: ActiveLoop | undefined;
      const build = async (stopAt?: number) => {
        waits = 0;
        loop = await executor(s, agent, async (_ms, signal) => {
          if (++waits === stopAt) loop?.stop("now");
          signal.throwIfAborted();
        }).start(s.ctx, s.repo, s.key, { resume: true });
        return (await loop.done).reason;
      };
      expect(await build(8)).toContain("Stopped");
      expect(await build(8)).toContain("Stopped");
      expect(await build()).toContain("WebSocket");
      expect(waits).toBe(8);
    });

    it("waits between two phases for a login that cannot be refreshed, and stops there at once", async () => {
      const { agent, calls } = scripted();
      const s = await setup(agent);
      const WAITS = /P2.*waits for the connection to the provider since/;
      const status = vi.spyOn(s.ctx.ui, "setStatus");
      const shown = () => status.mock.calls.at(-1)?.[1];
      let offline = 0;
      let looked = 0;
      const start = (paused: Pause, options = {}) =>
        new LoopExecutor(s.pi, {
          ...{ agent: scriptRunner(agent), pause: paused },
          preflight: async () => {
            looked++;
            if (offline-- > 0)
              throw new AgentOutage("OAuth refresh failed", "doubtful");
          },
        }).start(s.ctx, s.repo, s.key, options);
      const goesOffline = (times: number) => {
        const append = s.pi.appendEntry.getMockImplementation();
        s.pi.appendEntry.mockImplementationOnce((...args) => {
          offline = times;
          return append?.(...args);
        });
      };
      // Who starts a build is there to hear of it.
      offline = 1;
      await expect(start(async () => {})).rejects.toThrow("OAuth");
      goesOffline(2);
      const waits: number[] = [];
      let loop: ActiveLoop | undefined;
      loop = await start(async (ms, signal) => {
        waits.push(ms / 1000);
        if (waits.length === 1)
          await vi.waitFor(() => expect(shown()).toMatch(WAITS));
        if (waits.length === 2) {
          loop?.stop("now");
          looked = 0;
        }
        signal.throwIfAborted();
      });
      expect((await loop.done).reason).toBe("Stopped before P2 started");
      expect(waits).toEqual([15, 30]);
      // Nor is a login looked at any more.
      expect(looked).toBe(0);
      expect(s.state("P2")?.state).toBe("pending");
      // And before final acceptance.
      goesOffline(1);
      const second = await (await start(async () => {})).done;
      expect(second.reason).toContain("final acceptance passed");
      expect(calls("implement", "P2")).toHaveLength(1);
      // Not for ever: what may not pass ends the build in the end.
      const other = await setup(agent);
      looked = 0;
      let tries = 0;
      const last = await new LoopExecutor(other.pi, {
        ...{ agent: scriptRunner(agent) },
        pause: async () => {
          tries++;
        },
        preflight: async () => {
          if (++looked > 2) throw new AgentOutage("OAuth", "doubtful");
        },
      }).start(other.ctx, other.repo, other.key);
      expect(await last.done).toMatchObject({
        done: ["P1"],
        reason: "P2 did not start: OAuth",
        level: "error",
      });
      expect(tries).toBe(8);
    });

    it("does not go on where the worktree was put on another branch meanwhile", async () => {
      let asked = 0;
      const { agent } = scripted({
        hook(request) {
          if (request.stage === "code-review" && ++asked === 1) throw lost();
        },
      });
      const s = await setup(agent);
      const branch = git(s.worktree, "symbolic-ref", "--short", "HEAD");
      const loop = await executor(s, agent, async () => {
        // The commit and the change stay what they were.
        git(s.worktree, "checkout", "-q", "-b", "elsewhere");
      }).start(s.ctx, s.repo, s.key);
      expect((await loop.done).reason).toContain(`no longer on ${branch}`);
      expect(asked).toBe(1);
      git(s.worktree, "checkout", "-q", branch);
      const again = await executor(s, agent, async () => {}).start(
        ...([s.ctx, s.repo, s.key] as const),
      );
      expect((await again.done).done).toEqual(["P1", "P2"]);
      expect(git(s.worktree, "rev-list", "--count", "main..elsewhere")).toBe(
        "0",
      );
    });

    it("stops at once, holds nothing, and resumes with the attempts it had", async () => {
      let asked = 0;
      let failing = false;
      const { agent, calls } = scripted({
        hook(request) {
          if (request.stage !== "code-review") return;
          asked++;
          throw failing ? new Error("no valid answer") : lost();
        },
      });
      const s = await setup(agent);
      // Stopped in a wait more often than an attempt may fail.
      for (let i = 0; i < 3; i++) {
        let waiting = () => {};
        const waits = new Promise<void>((resolve) => {
          waiting = resolve;
        });
        const loop = await executor(s, agent, (_ms, signal) => {
          waiting();
          return new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason));
          });
        }).start(s.ctx, s.repo, s.key);
        await waits;
        // Another build could check meanwhile.
        const turn = await takeCheckSlot(
          ...([s.repo, "another", AbortSignal.timeout(100)] as const),
        );
        turn();
        loop.stop("now");
        expect((await loop.done).reason).toContain("Stopped");
        expect(buildOf(s.repo, s.key)).toBeUndefined();
      }
      expect(asked).toBe(3);
      failing = true;
      const { outcome } = await run(s);
      expect(outcome.reason).toContain("no valid answer");
      expect(asked).toBe(5);
      expect(journal(s, "step-resume")).toEqual([]);
      expect(calls("implement")).toHaveLength(1);
    });
  });
  it.each(["lint", "e2e"])(
    "preserves unexpected %s output outside the index and withholds acceptance",
    async (gate) => {
      const { agent } = scripted();
      const s = await setup(agent, { [gate]: "echo mine > generated.txt" });
      for (let i = 0; i < 2; i++) {
        // What the final checks left is in the way of the next start already.
        const reason =
          gate === "e2e" && i > 0
            ? await refusal(s, { resume: true })
            : (await run(s, { resume: true })).outcome.reason;
        expect(reason).toContain("generated.txt");
        expect(git(s.worktree, "ls-files", "generated.txt")).toBe("");
        expect(
          fs.readFileSync(path.join(s.worktree, "generated.txt"), "utf8"),
        ).toBe("mine\n");
        expect(loadRecords(s.repo, s.key).verification.last).toBeUndefined();
        expect(s.state("P1")?.state).toBe(gate === "e2e" ? "done" : "active");
      }
    },
  );
  it("builds the pending phases in file order, one commit each on the branch, then runs final acceptance", async () => {
    const { agent, calls, trace } = scripted();
    const s = await setup(agent);
    const base = git(s.worktree, "rev-parse", "HEAD");
    const { loop, outcome } = await run(s);
    expect(trace).toEqual([
      "implement",
      "code-review",
      "implement",
      "code-review",
      "verify",
    ]);
    expect(loop.phases).toEqual(["P1", "P2"]);
    expect(outcome).toMatchObject({
      done: ["P1", "P2"],
      reason: "Every phase is done and final acceptance passed",
    });
    const p1 = s.state("P1");
    const p2 = s.state("P2");
    expect(p1).toMatchObject({ state: "done", executor: { kind: "loop" } });
    expect(p2).toMatchObject({ state: "done", executor: { kind: "loop" } });
    // One commit per phase, on feature/<slug>, in file order.
    expect(git(s.worktree, "rev-parse", "HEAD")).toBe(p2?.commit);
    expect(git(s.worktree, "rev-parse", `${p2?.commit}^`)).toBe(p1?.commit);
    expect(git(s.worktree, "rev-parse", `${p1?.commit}^`)).toBe(base);
    expect(git(s.worktree, "log", "-2", "--format=%s").split("\n")).toEqual([
      "feat: Create b",
      "feat: Create a",
    ]);
    expect(git(s.worktree, "status", "--porcelain")).toBe("");
    expect(calls("implement").map((r) => contextOf(r).item.id)).toEqual([
      "P1",
      "P2",
    ]);
    // Every phase check gates each review round with the phase's acceptance.
    const review = contextOf(calls("code-review", "P1")[0]);
    expect(review.commands.map((c: { id: string }) => c.id)).toEqual([
      "A1",
      "lint",
    ]);
    expect(review.item.files).toEqual(["a.txt"]);
    // P1 is bound to G7: its implementer and its reviewer read the point's
    // text, in the item and as a section. P2 cites none and gets neither.
    const bound = [{ id: "G7", text: "Own name: Each file names itself" }];
    const section =
      "Design points this item realizes (binding: it is built the way each says):\n- G7: Own name: Each file names itself";
    expect(contextOf(calls("implement", "P1")[0]).item.design).toEqual(bound);
    expect(calls("implement", "P1")[0].prompt).toContain(
      `## Design\n\n${section}`,
    );
    expect(review.item.design).toEqual(bound);
    expect(calls("code-review", "P1")[0].prompt).toContain(section);
    expect(contextOf(calls("implement", "P2")[0]).item.design).toEqual([]);
    // Nowhere in what P2's stages are sent: not as a section, not as
    // direction, not in the spec's other items.
    for (const request of [
      ...calls("implement", "P2"),
      ...calls("code-review", "P2"),
    ]) {
      expect(request.prompt).not.toContain("G7");
      expect(request.prompt).not.toContain("Each file names itself");
      expect(request.prompt).not.toContain("Design points this item realizes");
    }
    expect(calls("implement", "P2")[0].prompt).not.toContain("## Design");
    // P1's stages read it once as a section and once in the item, never
    // as direction binding every phase.
    expect(
      contextOf(calls("implement", "P1")[0]).spec.direction.map(
        (d: { briefIds: string[] }) => d.briefIds[0],
      ),
    ).toEqual(["D1", "D1"]);
    expect(
      calls("code-review", "P1")[0].prompt.split("Each file names itself"),
    ).toHaveLength(2);
    // Final acceptance: phase and final checks, the plan's, then verify.
    expect(calls("verify")).toHaveLength(1);
    const [{ prompt: inspected }] = calls("verify");
    expect(inspected).toContain("### R1\n\nDeliver a.txt\n\n### R2\n");
    // The design reaches the verifier under its own id, once.
    expect(inspected.split("Each file names itself")).toHaveLength(2);
    expect(inspected).toContain("### G7\n\nOwn name: Each file names itself\n");
    // The verifier sees which phase was bound to which design point.
    expect(inspected).toMatch(/^- P1 .* \(.*G7\)$/m);
    expect(inspected).not.toMatch(/^- P2 .*G7/m);
    expect(
      contextOf(calls("verify")[0]).checks.map(
        (c: { id: string; ok: boolean }) => [c.id, c.ok],
      ),
    ).toEqual([
      ["lint", true],
      ["e2e", true],
      ["A1", true],
      ["A2", true],
      ["final", true],
    ]);
    // The verifier judges against the decisions the phases were built under.
    expect(inspected).toContain("- D1: Which line ending? → LF");
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("idle");
    expect(
      fs.readFileSync(
        path.join(objectiveDir(s.repo, s.key), "report.md"),
        "utf8",
      ),
    ).toContain(`Final acceptance: passed on ${p2?.commit?.slice(0, 7)}`);
    const report = loadReport(s.repo, s.key);
    expect(report.deliverable).toEqual({ state: "verified" });
    expect(report.phases).toEqual([
      expect.objectContaining({
        id: "P1",
        executor: { kind: "loop" },
        commit: p1?.commit,
        rounds: 1,
        repairs: 0,
        declines: [],
        unresolved: [],
        checks: [
          { id: "A1", passed: true },
          { id: "lint", passed: true },
        ],
      }),
      expect.objectContaining({ id: "P2", commit: p2?.commit }),
    ]);
    const journaled = journalEvents(s.repo, s.key);
    expect(journaled.find((e) => e.type === "executor-started")?.data).toEqual({
      executor: { kind: "loop" },
      phases: ["P1", "P2"],
    });
    expect(journaled.at(-1)?.type).toBe("executor-stopped");
    expect(journaled.find((e) => e.type === "final-acceptance")?.data).toEqual({
      commit: p2?.commit,
      passed: true,
      intent: expect.any(String),
    });
    expect(s.notices().some((n) => n.startsWith("P1 done"))).toBe(true);
    // Checkpoints live under loop/P<n>/<attempt>/.
    expect(latestAttempt(s.repo, s.key, "P1")).toMatch(/loop\/P1\/1$/);
    // The lock is released: another loop may start (and finds nothing).
    expect(s.executor.active.size).toBe(0);
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "Every phase is done; nothing to run",
    );
  });

  it("stops after --until, leaving later phases pending and final acceptance unrun", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.reason).toBe("Stopped after P1 (--until)");
    expect(s.state("P1")?.state).toBe("done");
    expect(s.state("P2")?.state).toBe("pending");
    expect(calls("verify")).toHaveLength(0);
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("ready");
  });

  it("stops after this phase: the current phase commits, then the loop stops", async () => {
    let loop: ActiveLoop | undefined;
    const { agent } = scripted({
      hook: (request) => {
        if (request.stage === "implement") loop?.stop("after");
        return undefined;
      },
    });
    const s = await setup(agent);
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    const outcome = await loop.done;
    expect(outcome).toMatchObject({ done: ["P1"], reason: "Stopped after P1" });
    expect(s.state("P1")?.state).toBe("done");
    expect(s.state("P2")?.state).toBe("pending");
  });

  it.each([
    ["further", { until: "P1" }, ["P2"], ["P1", "P2"]],
    ["to the end", { until: "P1" }, [undefined], ["P1", "P2"]],
    ["nearer", {}, ["P1"], ["P1"]],
    ["back again", { until: "P1" }, [undefined, "P1"], ["P1"]],
  ])(
    "goes on %s once the user moves where it stops while it runs",
    async (_how, options, moves, done) => {
      let loop: ActiveLoop | undefined;
      const phases: string[][] = [];
      const { agent, calls } = scripted({
        hook: (request, context) => {
          const item = context.item as { id: string } | undefined;
          if (request.stage === "implement" && item?.id === "P1")
            for (const until of moves) {
              loop?.limit(until);
              phases.push([...(loop?.phases ?? [])]);
            }
          return undefined;
        },
      });
      const s = await setup(agent);
      loop = await s.executor.start(s.ctx, s.repo, s.key, options);
      const outcome = await loop.done;
      expect(outcome.done).toEqual(done);
      expect(phases.at(-1)).toEqual(done);
      expect(calls("verify")).toHaveLength(done.length > 1 ? 1 : 0);
      expect(loop.until()).toBe(moves.at(-1));
      expect(() => loop?.limit("P2")).toThrow("start it again once it is over");
    },
  );

  it("lifts a stop that has not come to pass, and moves to no phase that is done", async () => {
    let loop: ActiveLoop | undefined;
    let refused: unknown;
    const { agent } = scripted({
      hook: (request, context) => {
        const item = context.item as { id: string } | undefined;
        if (request.stage !== "implement") return undefined;
        if (item?.id === "P1") {
          loop?.stop("after");
          loop?.limit(undefined);
        } else
          try {
            loop?.limit("P1");
          } catch (error) {
            refused = error;
          }
        return undefined;
      },
    });
    const s = await setup(agent);
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    expect((await loop.done).done).toEqual(["P1", "P2"]);
    expect(String(refused)).toContain("P1 is already done");
  });

  it("refuses a stop after a phase already done, and keeps the boundary it had", async () => {
    let loop: ActiveLoop | undefined;
    let refused: unknown;
    const { agent } = scripted({
      hook: (request, context) => {
        if (
          request.stage === "implement" &&
          (context.item as { id: string } | undefined)?.id === "P2"
        )
          try {
            loop?.stop("after", "P1");
          } catch (error) {
            refused = error;
          }
        return undefined;
      },
    });
    const s = await setup(agent);
    loop = await s.executor.start(s.ctx, s.repo, s.key, { until: "P2" });
    const outcome = await loop.done;
    expect(String(refused)).toContain("P1 is already done");
    expect(outcome).toMatchObject({
      done: ["P1", "P2"],
      // The plan's last phase is no early stop: its acceptance follows.
      reason: "Every phase is done and final acceptance passed",
    });
  });

  it("sends the verifier the output of a check as a file, and the same prompt again when resumed", async () => {
    const { s, calls } = await interruptedVerification({
      e2e: "yes 'passed a case' | head -n 80000; echo $RANDOM$RANDOM",
    });
    const resumed = await s.executor.start(s.ctx, s.repo, s.key);
    expect((await resumed.done).reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    const [first, second] = calls("verify").map((request) => request.prompt);
    expect(second).toBe(first);
    expect(first.length).toBeLessThan(5000);
    // All of it is where the prompt says, outside the worktree.
    const [, request] = /^They are in (\S+), outside the worktree\./m.exec(
      first,
    ) ?? ["", ""];
    expect(path.relative(s.worktree, request)).toMatch(/^\.\./);
    const [file] = fs
      .readdirSync(path.join(request, "checks"))
      .filter((name) => name.endsWith("-e2e.txt"));
    const printed = fs.readFileSync(path.join(request, "checks", file), "utf8");
    const { detail } = contextOf(calls("verify")[1]).checks.find(
      (c: { id: string }) => c.id === "e2e",
    );
    expect(detail.length).toBeGreaterThan(1024 * 1024);
    expect(printed).toContain(detail);
  });

  it("gives the inspector a shell and no tool that edits, and what each phase's implementer said last", async () => {
    const long = `Ran the product. ${"It answered as asked. ".repeat(600)}`;
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round === 0 ? [high()] : []),
      hook(request, context) {
        const item = context.item as { id: string; title: string } | undefined;
        if (request.stage !== "implement" || item?.id !== "P2") return;
        fs.writeFileSync(path.join(String(request.options.cwd), "b.txt"), "P2");
        return {
          message: `feat: ${item.title}`,
          summary: long,
          declines: [],
          status: "done",
          questions: [],
          readings: [],
        };
      },
    });
    const s = await setup(agent);
    const { outcome } = await run(s);
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    const [verify] = calls("verify");
    expect(verify.options.tools).toEqual([
      "read",
      "grep",
      "find",
      "ls",
      "bash",
    ]);
    expect(verify.options.web).toBeUndefined();
    for (const review of calls("code-review")) {
      expect(review.options.tools).toEqual(verify.options.tools);
      expect(review.options.web).toBeUndefined();
    }
    const { reports, base, commit, ran } = contextOf(verify);
    // What ran is named by its line, the repository's own checks too.
    expect(ran).toContainEqual({ id: "e2e", line: "bash -c true" });
    expect(ran.map((c: { id: string }) => c.id)).toEqual(
      contextOf(verify).checks.map((c: { id: string }) => c.id),
    );
    expect(base).toMatch(/^[0-9a-f]{40}$/);
    expect(base).not.toBe(commit);
    // Every turn of P1, which was repaired: what the first one saw in the
    // product, the second need not repeat.
    expect(reports[0]).toEqual({
      phase: "P1",
      title: s.state("P1")?.title,
      turns: [
        { turn: "implement", reported: "Wrote it" },
        { turn: "repair/round-1", reported: "Repaired" },
      ],
    });
    // None is cut: they are files, one for each phase, and not in the prompt.
    expect(reports[1]).toEqual({
      phase: "P2",
      title: s.state("P2")?.title,
      turns: [{ turn: "implement", reported: long.trim() }],
    });
    expect(verify.prompt).not.toContain("Ran the product.");
    const [, request] =
      /^They are in (\S+), outside/m.exec(verify.prompt) ?? [];
    expect(
      fs.readFileSync(path.join(String(request), "reports/P2.md"), "utf8"),
    ).toContain(long.trim());
  });

  it("reads a phase's reports off its last attempt that has a turn, each turn once and whole", async () => {
    const s = await setup(scripted().agent);
    const plan = s.plan() as InstalledPlan;
    const [p1] = plan.phases;
    const done = (id: string) => ({ ...p1, id, state: "done" as const });
    const turn = (
      phase: string,
      attempt: number,
      step: string,
      text: string,
    ) => {
      const directory = path.join(loopDir(s.repo, s.key), phase, `${attempt}`);
      const file = `${phase}-${step.replaceAll("/", "-")}.json`;
      fs.mkdirSync(path.join(directory, "plans"), { recursive: true });
      fs.writeFileSync(
        path.join(directory, "plans", file),
        JSON.stringify({ summary: text }),
      );
      event(directory, "stage-completed", {
        key: `${phase}/${step}`,
        digest: "d",
      });
      return directory;
    };
    // The clock of each turn is its own: the order of the phases is theirs.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2020-01-02") });
    onTestFinished(() => void vi.useRealTimers());
    // An attempt that only went on has the work of the one before it.
    turn("P1", 1, "implement", "first");
    fs.mkdirSync(path.join(loopDir(s.repo, s.key), "P1", "2"));
    // P2 was finished before P1: what P1 changed, P2's record does not show.
    vi.setSystemTime(Date.parse("2020-01-01"));
    // A turn that was cut off as it completed, and so ran twice.
    turn("P2", 1, "implement", "lost");
    turn("P2", 1, "implement", "short");
    turn("P2", 1, "repair/round-1", "word ".repeat(4000));
    // Records that do not read say nothing, and no earlier attempt for them.
    turn("P3", 1, "implement", "abandoned");
    fs.writeFileSync(
      path.join(turn("P3", 2, "implement", "x"), "events.jsonl"),
      "{\n",
    );
    const reports = builderReports(s.repo, s.key, {
      ...plan,
      phases: [done("P1"), done("P2"), done("P3"), { ...p1, id: "P4" }],
    });
    expect(reports.map((r) => r.phase)).toEqual(["P2", "P1"]);
    expect(reports[1].turns).toEqual([
      { turn: "implement", reported: "first" },
    ]);
    expect(reports[0].turns).toEqual([
      { turn: "implement", reported: "short" },
      { turn: "repair/round-1", reported: "word ".repeat(4000).trim() },
    ]);
  });

  describe("an acceptance that an older Orca began", () => {
    /** The attempt of an interrupted acceptance, its verifier's step renamed as that Orca had it. */
    const older = (s: Setup, name: string) => {
      const final = path.join(loopDir(s.repo, s.key), "final");
      const directory = path.join(final, fs.readdirSync(final)[0]);
      for (const journal of fs
        .readdirSync(directory, { recursive: true })
        .map(String)
        .filter((file) => file.endsWith(".jsonl"))) {
        const file = path.join(directory, journal);
        fs.writeFileSync(
          file,
          fs
            .readFileSync(file, "utf8")
            .replaceAll("final/appraisal", name)
            .replaceAll('"builder-reports"', '"final-reports"'),
        );
      }
      return directory;
    };
    const passed = "Every phase is done and final acceptance passed";

    /** What the step was called before, each under another question. */
    const names = ["final/inspection", "final/verdict", "final/judgement"];
    it.each(names)(
      "goes on with what its checks said, and asks its own inspector: %s",
      async (name) => {
        const { s, calls } = await interruptedVerification();
        const directory = older(s, name);
        expect((await run(s)).outcome.reason).toBe(passed);
        expect(fs.readdirSync(path.dirname(directory))).toHaveLength(1);
        expect(
          events(directory).filter(
            (e) =>
              e.type === "final-ran" &&
              (e.data as { result: { id: string } }).result.id === "e2e",
          ),
        ).toHaveLength(1);
        expect(contextOf(calls("verify")[1]).reports).toHaveLength(2);
      },
    );

    it.each(names)(
      "is left behind once its verifier answered: %s",
      async (name) => {
        const { s, calls } = await interruptedVerification();
        const directory = older(s, name);
        event(directory, "stage-completed", {
          key: name,
          digest: "d",
        });
        expect((await run(s)).outcome.reason).toBe(passed);
        expect(fs.readdirSync(path.dirname(directory))).toHaveLength(2);
        expect(calls("verify")).toHaveLength(2);
      },
    );
  });

  it("leaves an interrupted acceptance behind that took a decision of the user's for the build's own", async () => {
    const { s, calls } = await interruptedVerification();
    const final = path.join(loopDir(s.repo, s.key), "final");
    const file = path.join(final, fs.readdirSync(final)[0], "contract.json");
    const contract = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...contract, own: ["D1"] }));
    expect((await run(s)).outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(fs.readdirSync(final)).toHaveLength(2);
    expect(contextOf(calls("verify")[1])).not.toHaveProperty("own");
  });

  describe("a reviewer that tried something in the worktree", () => {
    const git = async (s: Setup, ...args: string[]) =>
      (await s.pi.exec("git", args, { cwd: s.worktree })).stdout.trim();
    const allPassed = "Every phase is done and final acceptance passed";
    /** Reviewers of which the first `times` do `what` in the checkout. */
    const trying = (
      times: number,
      what: (cwd: string) => void,
      script: Script = {},
    ) => {
      let run = 0;
      return scripted({
        ...script,
        hook(request) {
          if (request.stage === "code-review" && run++ < times)
            what(String(request.options.cwd));
        },
      });
    };

    it("counts all the same when only files that git ignores came of it", async () => {
      const { agent, calls } = trying(9, (cwd) => {
        fs.mkdirSync(path.join(cwd, "out"), { recursive: true });
        fs.writeFileSync(path.join(cwd, "out", "report.log"), "ran\n");
      });
      const s = await setup(agent);
      fs.mkdirSync(path.join(s.repo.commonDir, "info"), { recursive: true });
      fs.appendFileSync(
        path.join(s.repo.commonDir, "info", "exclude"),
        "out/\n",
      );
      expect((await run(s)).outcome.reason).toBe(allPassed);
      // One review a phase, and what it left stays.
      expect(calls("code-review")).toHaveLength(2);
      expect(fs.existsSync(path.join(s.worktree, "out", "report.log"))).toBe(
        true,
      );
      expect(s.notices().join("\n")).not.toContain("changed during");
    });

    it("has the phase put back as it was checked, with what it left kept in git, and is asked again", async () => {
      const { agent, calls } = trying(1, (cwd) => {
        // A file of the phase's staged change, and one of its own.
        fs.writeFileSync(path.join(cwd, "a.txt"), "tried\n");
        fs.writeFileSync(path.join(cwd, "probe.test"), "probe\n");
      });
      const s = await setup(agent);
      const base = await git(s, "rev-parse", "HEAD");
      expect((await run(s)).outcome.reason).toBe(allPassed);
      const [first, again] = calls("code-review");
      expect(calls("code-review")).toHaveLength(3);
      expect(again.prompt).toBe(first.prompt);
      const ref = `refs/orca/${s.key}/inspection-${base.slice(0, 12)}`;
      expect(await git(s, "show", `${ref}:probe.test`)).toBe("probe");
      expect(await git(s, "show", `${ref}:a.txt`)).toBe("tried");
      // What was committed is what the implementer made.
      const phase = await git(s, "rev-list", "--reverse", `${base}..HEAD`);
      const [commit] = phase.split("\n");
      expect(await git(s, "show", `${commit}:a.txt`)).not.toBe("tried");
      expect(await git(s, "show", "--name-only", "--format=", commit)).toBe(
        "a.txt",
      );
      expect(
        s.notices().filter((text) => text.includes("changed during")),
      ).toEqual([
        `Files in the worktree changed during the review of P1: a.txt, probe.test. The checked version is back there, and it is looked at once more.\nThe agent may have changed them, or you: nothing is lost. See the changes with git show ${ref} (what was only staged: git show ${ref}-staged), and once the build has ended bring a file back with git restore --source=${ref} -- <file>`,
      ]);
      // The report has it too, once, and what it says to do does it.
      const report = fs.readFileSync(
        path.join(objectiveDir(s.repo, s.key), "report.md"),
        "utf8",
      );
      expect(report.split("Files in the worktree changed during")).toHaveLength(
        2,
      );
      expect(report).toContain(
        `P1: a.txt, probe.test. They were taken out of it. The agent may have changed them, or you: nothing is lost. See the changes with git show ${ref}`,
      );
      await git(s, "restore", `--source=${ref}`, "--", "probe.test");
      expect(fs.readFileSync(path.join(s.worktree, "probe.test"), "utf8")).toBe(
        "probe\n",
      );
    });

    it("gives the worktree its secrets back after a review, and moves a file that was made in the place of one aside", async () => {
      const seen: string[] = [];
      const { agent } = scripted({
        hook(request) {
          const env = path.join(String(request.options.cwd), ".env");
          const has = fs.existsSync(env)
            ? fs.readFileSync(env, "utf8").trim()
            : "none";
          seen.push(`${request.stage} ${has}`);
          if (request.stage === "code-review") fs.writeFileSync(env, "A=0\n");
        },
      });
      const s = await setup(agent);
      const exclude = path.join(s.repo.commonDir, "info", "exclude");
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.appendFileSync(exclude, ".env\n");
      const secrets = path.join(s.repo.root, ".orca", "secrets");
      fs.mkdirSync(secrets, { recursive: true });
      fs.writeFileSync(path.join(secrets, ".env"), "A=1\n");
      expect((await run(s)).outcome.reason).toBe(allPassed);
      expect(seen.filter((line) => line.startsWith("code-review"))).toEqual([
        "code-review none",
        "code-review none",
      ]);
      expect(seen.filter((line) => !line.startsWith("code-review"))).toEqual(
        seen
          .filter((line) => !line.startsWith("code-review"))
          .map((line) => `${line.split(" ")[0]} A=1`),
      );
      const said = s.notices().filter((text) => text.includes(".env"));
      expect(said).toHaveLength(2);
      expect(said[0]).toMatch(
        /^A file was made at \.env during a review, where the worktree has the link to your secrets file\. The link is back, and the file is now \//,
      );
      const aside = said[0].split("the file is now ")[1];
      expect(fs.readFileSync(aside, "utf8")).toBe("A=0\n");
      expect(fs.readFileSync(path.join(secrets, ".env"), "utf8")).toBe("A=1\n");
    });

    it("stops the build the second time, with the files where they are", async () => {
      const { agent, calls } = trying(2, (cwd) =>
        fs.writeFileSync(path.join(cwd, "probe.test"), "probe\n"),
      );
      const s = await setup(agent);
      expect((await run(s)).outcome.reason).toMatch(
        /candidate changed \(probe\.test\)/,
      );
      expect(calls("code-review")).toHaveLength(2);
      expect(fs.existsSync(path.join(s.worktree, "probe.test"))).toBe(true);
    });

    it("puts it back once in an attempt, not once in each round", async () => {
      let asked = 0;
      const { agent, calls } = trying(
        9,
        (cwd) => {
          // Not the one that is asked again: its finding makes a second round.
          if (++asked !== 2)
            fs.writeFileSync(path.join(cwd, "probe.test"), "probe\n");
        },
        { review: (_id, asked) => (asked < 2 ? [high()] : []) },
      );
      const s = await setup(agent);
      expect((await run(s)).outcome.reason).toMatch(
        /candidate changed \(probe\.test\)/,
      );
      expect(calls("code-review")).toHaveLength(3);
    });
  });

  describe("an inspector that changed the worktree", () => {
    const git = async (s: Setup, ...args: string[]) =>
      (await s.pi.exec("git", args, { cwd: s.worktree })).stdout.trim();
    const finalDirectory = (s: Setup) => {
      const final = path.join(loopDir(s.repo, s.key), "final");
      return path.join(final, fs.readdirSync(final)[0]);
    };
    /** An inspector that leaves a changed file and a new one, its first `times` runs. */
    const meddling = (times: number, also?: (cwd: string) => void) => {
      let run = 0;
      return scripted({
        hook(request) {
          if (request.stage !== "verify" || run++ >= times) return;
          const cwd = String(request.options.cwd);
          fs.writeFileSync(path.join(cwd, "a.txt"), `tried ${run}\n`);
          fs.writeFileSync(path.join(cwd, "left.txt"), `left ${run}\n`);
          also?.(cwd);
        },
      });
    };

    it("puts the checked version back, keeps what it took out in git, and inspects once more", async () => {
      const { agent, calls } = meddling(1);
      const s = await setup(agent);
      const { outcome } = await run(s);
      expect(outcome.reason).toBe(
        "Every phase is done and final acceptance passed",
      );
      expect(calls("verify")).toHaveLength(2);
      expect(calls("verify")[1].prompt).toBe(calls("verify")[0].prompt);
      expect(await git(s, "status", "--porcelain")).toBe("");
      const tip = await git(s, "rev-parse", "HEAD");
      const ref = `refs/orca/${s.key}/inspection-${tip.slice(0, 12)}`;
      expect(await git(s, "rev-parse", `${ref}^`)).toBe(tip);
      expect(await git(s, "show", `${ref}:a.txt`)).toBe("tried 1");
      expect(await git(s, "show", `${ref}:left.txt`)).toBe("left 1");
      const said = s.notices().filter((text) => text.includes("inspection"));
      expect(said).toEqual([
        `Files in the worktree changed during the final inspection: a.txt, left.txt. The checked version is back there, and it is looked at once more.\nThe agent may have changed them, or you: nothing is lost. See the changes with git show ${ref}, and once the build has ended bring a file back with git restore --source=${ref} -- <file>`,
      ]);
      // The verdict that counts is the second inspector's.
      expect(
        events(finalDirectory(s)).filter((e) => e.type === "stage-completed"),
      ).toHaveLength(1);
    });

    it("takes a file for this inspection's that is stamped by a clock a tick behind", async () => {
      // Linux stamps a file with the time of its last tick, so one written
      // right away is older than the moment the inspection began.
      const { agent, calls } = meddling(1, (cwd) => {
        const began = events(finalDirectory(s)).findLast(
          (e) => e.type === "stage",
        )?.at;
        const tick = (Date.parse(String(began)) - 5) / 1000;
        for (const file of ["a.txt", "left.txt"])
          fs.utimesSync(path.join(cwd, file), tick, tick);
      });
      const s: Setup = await setup(agent);
      const { outcome } = await run(s);
      expect(outcome.reason).toBe(
        "Every phase is done and final acceptance passed",
      );
      expect(calls("verify")).toHaveLength(2);
    });

    it("stops the build the second time, with the files where they are, and takes no verdict of either", async () => {
      const { agent, calls } = meddling(2);
      const s = await setup(agent);
      const { outcome } = await run(s);
      expect(outcome.reason).toMatch(
        /^Final acceptance stopped: manual recovery required: verify: candidate changed \(left\.txt\)/,
      );
      expect(calls("verify")).toHaveLength(2);
      expect(fs.readFileSync(path.join(s.worktree, "left.txt"), "utf8")).toBe(
        "left 2\n",
      );
      // What the first one left is in git all the same.
      const ref = `refs/orca/${s.key}/inspection-${(await git(s, "rev-parse", "HEAD")).slice(0, 12)}`;
      expect(await git(s, "show", `${ref}:left.txt`)).toBe("left 1");
      // Put back by hand, it is inspected anew: what an inspector said of a
      // worktree it had changed is no verdict.
      await git(s, "checkout", "--", "a.txt");
      fs.rmSync(path.join(s.worktree, "left.txt"));
      expect((await run(s, { resume: true })).outcome.reason).toBe(
        "Every phase is done and final acceptance passed",
      );
      expect(calls("verify")).toHaveLength(3);
    });

    it("takes nothing out that git would not keep byte for byte", async () => {
      const { agent, calls } = meddling(1, (cwd) => {
        const run = (...args: string[]) =>
          execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
        run("config", "filter.loud.clean", "tr a-z A-Z");
        fs.writeFileSync(
          path.resolve(cwd, run("rev-parse", "--git-path", "info/attributes")),
          "left.txt filter=loud\n",
        );
      });
      const s = await setup(agent);
      const { outcome } = await run(s);
      expect(outcome.reason).toMatch(
        /^Final acceptance stopped: .*candidate changed/,
      );
      expect(calls("verify")).toHaveLength(1);
      expect(fs.readFileSync(path.join(s.worktree, "left.txt"), "utf8")).toBe(
        "left 1\n",
      );
      // What git made of it is on the ref, which is why the file stays.
      const ref = `refs/orca/${s.key}/inspection-${(await git(s, "rev-parse", "HEAD")).slice(0, 12)}`;
      expect(await git(s, "show", `${ref}:left.txt`)).toBe("LEFT 1");
    });

    it("takes nothing out while more than files of this inspection changed", async () => {
      const gitIn = (cwd: string, ...args: string[]) =>
        execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      const gitFile = (cwd: string, name: string) =>
        path.resolve(cwd, gitIn(cwd, "rev-parse", "--git-path", name));
      const cases: Array<{
        before?: (cwd: string) => void;
        during: (cwd: string) => void;
      }> = [
        // An ignore rule: what it hid would be taken out too.
        {
          during: (cwd) =>
            fs.writeFileSync(path.join(cwd, ".gitignore"), "x\n"),
        },
        // A file that was there before, ignored by a rule that is gone.
        {
          before(cwd) {
            fs.writeFileSync(gitFile(cwd, "info/exclude"), "local.env\n");
            fs.writeFileSync(path.join(cwd, "local.env"), "KEY=1\n");
            fs.utimesSync(path.join(cwd, "local.env"), 1, 1);
          },
          during: (cwd) => fs.writeFileSync(gitFile(cwd, "info/exclude"), ""),
        },
        // A merge under way: its state is not in the files.
        {
          during: (cwd) =>
            fs.writeFileSync(
              gitFile(cwd, "MERGE_HEAD"),
              `${gitIn(cwd, "rev-parse", "HEAD")}\n`,
            ),
        },
        // Something staged: which changes were chosen is in no file.
        { during: (cwd) => void gitIn(cwd, "rm", "-q", "--cached", "b.txt") },
        { during: (cwd) => void gitIn(cwd, "add", "left.txt") },
        // An edit from before, hidden by a flag that is taken off.
        {
          before(cwd) {
            const [file] = gitIn(cwd, "ls-files").split("\n");
            gitIn(cwd, "update-index", "--assume-unchanged", file);
            fs.appendFileSync(path.join(cwd, file), "mine\n");
            fs.utimesSync(path.join(cwd, file), 1, 1);
          },
          during(cwd) {
            const [file] = gitIn(cwd, "ls-files").split("\n");
            gitIn(cwd, "update-index", "--no-assume-unchanged", file);
          },
        },
        // A flag of the index, which is replaced whole.
        {
          during: (cwd) =>
            void gitIn(cwd, "update-index", "--assume-unchanged", "b.txt"),
        },
      ];
      for (const { before, during } of cases) {
        const { agent, calls } = meddling(1, during);
        const s = await setup(agent);
        before?.(s.worktree);
        const { outcome } = await run(s);
        // Said once, as any other change of the candidate is.
        expect(outcome.reason).toMatch(
          /^Final acceptance stopped: manual recovery required: verify: candidate changed \(/,
        );
        expect(calls("verify")).toHaveLength(1);
        expect(fs.existsSync(path.join(s.worktree, "left.txt"))).toBe(true);
        expect(
          await git(s, "for-each-ref", `refs/orca/${s.key}/inspection-*`),
        ).toBe("");
      }
    });

    it("stops on an inspector that left the branch, at the same commit too", async () => {
      const { agent, calls } = scripted({
        hook(request) {
          if (request.stage === "verify")
            execFileSync("git", ["switch", "-q", "--detach"], {
              cwd: String(request.options.cwd),
            });
        },
      });
      const s = await setup(agent);
      const { outcome } = await run(s);
      expect(outcome.reason).toMatch(
        /^Final acceptance stopped: .*The objective worktree is no longer on /,
      );
      expect(calls("verify")).toHaveLength(1);
    });

    it("resets nothing when the branch moved", async () => {
      const { agent, calls } = meddling(1, (cwd) =>
        execFileSync(
          "git",
          ["commit", "--allow-empty", "--no-verify", "-q", "-m", "moved"],
          { cwd },
        ),
      );
      const s = await setup(agent);
      const tip = () => git(s, "rev-parse", "HEAD");
      const { outcome } = await run(s);
      expect(outcome.reason).toMatch(/^Final acceptance stopped: /);
      expect(calls("verify")).toHaveLength(1);
      expect(await git(s, "log", "-1", "--format=%s")).toBe("moved");
      expect(fs.existsSync(path.join(s.worktree, "left.txt"))).toBe(true);
      expect(
        await git(s, "for-each-ref", `refs/orca/${s.key}/inspection-*`),
      ).toBe("");
      expect(await tip()).toMatch(/^[0-9a-f]{40}$/);
    });
  });

  it("keeps how the inspector came to each verdict, and says in the report what it found by running the product", async () => {
    const { agent } = scripted({ unmet: ["R2"], tried: ["R2"] });
    const s = await setup(agent);
    await run(s);
    expect(loadReport(s.repo, s.key).final?.open).toEqual([
      "R2 unmet (Deliver b.txt): R2 (found by running it)",
    ]);
    const [attempt] = fs.readdirSync(
      path.join(loopDir(s.repo, s.key), "final"),
    );
    const stored = JSON.parse(
      fs.readFileSync(
        path.join(
          loopDir(s.repo, s.key),
          "final",
          attempt,
          "verification",
          "final-appraisal.json",
        ),
        "utf8",
      ),
    );
    expect(
      stored.coverage.map((c: { briefId: string; by: string }) => [
        c.briefId,
        c.by,
      ]),
    ).toEqual([
      ["R1", "reading"],
      ["R2", "trying"],
      ["G7", "reading"],
      ["C1", "reading"],
    ]);
  });

  describe("an inspection that left entries out", () => {
    const attempts = (s: Setup) => {
      const final = path.join(loopDir(s.repo, s.key), "final");
      return fs.readdirSync(final).map((name) => path.join(final, name));
    };
    /** The inspections that completed in the only attempt, by their step. */
    const inspections = (s: Setup) =>
      events(attempts(s)[0]).flatMap((e) =>
        e.type === "stage-completed" ? [(e.data as { key: string }).key] : [],
      );
    const passed = "Every phase is done and final acceptance passed";

    it("is asked for those alone, once more and with the whole request, by an agent that begins anew", async () => {
      const { agent, calls } = scripted({
        omits: (run) => (run === 0 ? ["R2", "G7", "C1"] : []),
        tried: ["G7"],
      });
      const s = await setup(agent);
      expect((await run(s)).outcome.reason).toBe(passed);
      expect(calls("verify")).toHaveLength(2);
      const [first, rest] = calls("verify");
      const { judge, ...same } = contextOf(rest);
      expect(judge).toEqual(["R2", "G7", "C1"]);
      expect(same).toEqual(contextOf(first));
      const asked = /\n\n`judge`: .* nothing of R2, G7, C1\. .*\n/;
      expect(rest.prompt).toMatch(asked);
      expect(rest.prompt.replace(asked, "\n")).toBe(first.prompt);
      expect(inspections(s)).toEqual([
        "final/appraisal",
        "final/appraisal/rest",
      ]);
      expect(s.state("P3")).toBeUndefined();
    });

    it("asks again for one it could not read, whatever it says of it, and calls it not judged when nobody could", async () => {
      const unread = (id: string) => ({
        briefId: id,
        met: false,
        evidence: "the text is gone",
        by: "reading",
        unread: true,
      });
      const { agent, calls } = scripted({
        hook: (request, context) =>
          request.stage === "verify"
            ? {
                coverage: context.judge
                  ? [
                      unread("C1"),
                      {
                        ...unread("G7"),
                        met: true,
                        evidence: "saw it",
                        unread: false,
                      },
                    ]
                  : [
                      ...["R1", "R2"].map((id) => ({
                        ...unread(id),
                        met: true,
                        unread: false,
                      })),
                      unread("G7"),
                      unread("C1"),
                    ],
                differences: [],
                conflicts: [],
                history: [],
                blockers: context.judge
                  ? []
                  : [
                      {
                        briefId: "G7",
                        problem: "only a summary of the request is there",
                        by: "reading",
                      },
                    ],
              }
            : undefined,
      });
      const s = await setup(agent);
      await run(s);
      expect(calls("verify").map((r) => contextOf(r).judge)).toEqual([
        undefined,
        ["G7", "C1"],
      ]);
      // No gap, and no fix phase.
      expect(s.state("P3")).toBeUndefined();
      expect(loadReport(s.repo, s.key).final?.open).toEqual([
        "C1 (Write nothing outside a.txt and b.txt) was not judged: the verifier gave no verdict on it, also when it was asked for it again, so nobody can say whether it is met",
      ]);
    });

    it("counts what the second one found, in a constraint too, and drops what it says of others", async () => {
      const { agent, calls } = scripted({
        // The fix phase resolves nothing, so the build ends with it open.
        omits: () => ["C1"],
        hook: (request, context) =>
          request.stage === "verify" && context.judge
            ? {
                coverage: [
                  ...[
                    ["C1", "writes c.txt"],
                    ["R1", "no a.txt"],
                  ].map(([briefId, evidence]) => ({
                    ...{ briefId, evidence, met: false, by: "reading" },
                  })),
                ],
                ...{
                  differences: [],
                  conflicts: [],
                  history: [],
                  blockers: [],
                },
              }
            : undefined,
      });
      const s = await setup(agent);
      const { outcome } = await run(s);
      expect(s.state("P3")).toMatchObject({
        source: "verify",
        title: "Fix C1 after P2",
        goal: expect.stringContaining("C1 unmet: writes c.txt"),
      });
      expect(outcome.reason).toContain(
        "Final acceptance failed: C1 unmet (Write nothing outside a.txt and b.txt). No further fix phase",
      );
      expect(loadReport(s.repo, s.key).final?.open).toEqual([
        "C1 unmet (Write nothing outside a.txt and b.txt): writes c.txt",
      ]);
      // Each of the two acceptances asked twice.
      expect(calls("verify")).toHaveLength(4);
    });

    it("ends the build unverified with what stays unjudged, and adds no fix phase for it", async () => {
      const { agent, calls } = scripted({ omits: () => ["R2", "G7"] });
      const s = await setup(agent);
      const { outcome } = await run(s);
      expect(calls("verify")).toHaveLength(2);
      expect(s.state("P3")).toBeUndefined();
      expect(outcome.reason).toContain(
        "Final acceptance failed: not judged: R2, G7. No further fix phase: no fix phase can judge what the verifier left out",
      );
      const report = loadReport(s.repo, s.key);
      expect(report.deliverable.state).toBe("unverified");
      expect(report.final).toMatchObject({
        kinds: ["unchecked", "unchecked"],
        open: [
          "R2 (Deliver b.txt) was not judged: the verifier gave no verdict on it, also when it was asked for it again, so nobody can say whether it is met",
          "G7 Own name was not judged: the verifier gave no verdict on it, also when it was asked for it again, so nobody can say whether it is met",
        ],
      });
      // The next start verifies again, as after any unverified end.
      const again = await run(s);
      expect(again.outcome.reason).toContain("not judged: R2, G7");
      expect(calls("verify")).toHaveLength(4);
    });

    it("adds a fix phase for a real gap beside it, for that gap alone", async () => {
      const { agent } = scripted({ omits: () => ["G7"], unmet: ["R2"] });
      const s = await setup(agent);
      await run(s);
      const fix = s.state("P3");
      expect(fix?.title).toBe("Fix R2 after P2");
      expect(fix?.goal).not.toContain("G7");
      expect(
        journalEvents(s.repo, s.key).flatMap((e) =>
          e.type === "phase-added"
            ? [(e.data as { open?: string[] }).open]
            : [],
        ),
      ).toEqual([["R2"]]);
    });

    it("has all that is open in the report where the build ends before the fix phase, and settles nothing", async () => {
      const left = ["R1", "G7", "C1"];
      const unmet = ["R2"];
      let loop: ActiveLoop | undefined;
      const { agent, calls } = scripted({
        omits: () => (unmet.length ? left : []),
        unmet,
        hook(request, { item }) {
          // The user has the build end with this acceptance.
          if (request.stage === "verify") {
            loop?.stop("after");
            loop = undefined;
          }
          // Delivered by the fix phase.
          if (
            request.stage === "implement" &&
            (item as { id: string }).id === "P3"
          )
            unmet.length = 0;
        },
      });
      const s = await setup(agent);
      loop = await s.executor.start(s.ctx, s.repo, s.key);
      await loop.done;
      expect(s.state("P3")?.state).toBe("pending");
      const report = loadReport(s.repo, s.key);
      expect(report.final?.open).toHaveLength(4);
      expect(report.final?.kinds).toEqual([
        "defect",
        ...left.map(() => "unchecked"),
      ]);
      expect(report.deliverable.state).toBe("verified");
      const records = loadRecords(s.repo, s.key);
      expect(records.verification.last).toBeUndefined();
      const tip = git(s.worktree, "rev-parse", "--short=7", "HEAD");
      const read = () =>
        fs.readFileSync(
          path.join(objectiveDir(s.repo, s.key), "report.md"),
          "utf8",
        );
      expect(read()).toContain(`Open at final acceptance on ${tip}`);
      expect(read()).toContain("G7 Own name was not judged");
      // The next acceptance has the last word, and nothing of this is left.
      expect((await run(s)).outcome.reason).toBe(passed);
      expect(calls("verify")).toHaveLength(3);
      expect(loadReport(s.repo, s.key).final?.open).toEqual([]);
      expect(read()).not.toContain("Open at final acceptance");
    });

    it("hands a failed setup of the worktree to each of the two", async () => {
      const { agent, calls } = scripted({
        omits: (run) => (run === 0 ? ["G7"] : []),
      });
      const s = await setup(agent);
      await run(s, { until: "P1" });
      fs.writeFileSync(
        path.join(s.repo.root, ".orca", "setup"),
        "#!/bin/sh\nexit 3\n",
        { mode: 0o755 },
      );
      await run(s);
      const heard = calls("verify").map(
        (r) => /^Provisioning: .*$/m.exec(r.prompt)?.[0],
      );
      expect(heard).toHaveLength(2);
      expect(heard[0]).toMatch(/^Provisioning: FAILED \(rc 3\)/);
      expect(heard[1]).toBe(heard[0]);
    });

    it("goes on with the second one after a stop during it, and never asks the first again", async () => {
      let loop: ActiveLoop | undefined;
      const { agent, calls } = scripted({
        omits: (run) => (run === 0 ? ["G7"] : []),
        hook(request, context) {
          if (request.stage !== "verify" || !context.judge || !loop) return;
          loop.stop("now");
          loop = undefined;
          throw new Error("killed");
        },
      });
      const s = await setup(agent);
      loop = await s.executor.start(s.ctx, s.repo, s.key);
      expect((await loop.done).reason).toMatch(
        /^Stopped during final acceptance/,
      );
      expect((await run(s, { resume: true })).outcome.reason).toBe(passed);
      expect(attempts(s)).toHaveLength(1);
      const asked = calls("verify").map((r) => contextOf(r).judge);
      expect(asked).toEqual([undefined, ["G7"], ["G7"]]);
      expect(calls("verify")[2].prompt).toBe(calls("verify")[1].prompt);
    });

    it("puts the checked version back after the second one changed it, and asks that one alone again, over a stop too", async () => {
      let meddled = false;
      let loop: ActiveLoop | undefined;
      const { agent, calls } = scripted({
        omits: (run) => (run === 0 ? ["G7"] : []),
        hook(request, context) {
          if (request.stage !== "verify" || !context.judge) return;
          const cwd = String(request.options.cwd);
          if (!meddled) {
            meddled = true;
            fs.writeFileSync(path.join(cwd, "left.txt"), "left\n");
            return;
          }
          // Cut off right after the worktree was put back.
          if (loop) {
            loop.stop("now");
            loop = undefined;
            throw new Error("aborted");
          }
        },
      });
      const s = await setup(agent);
      loop = await s.executor.start(s.ctx, s.repo, s.key);
      expect((await loop.done).reason).toMatch(
        /^Stopped during final acceptance/,
      );
      expect(fs.existsSync(path.join(s.worktree, "left.txt"))).toBe(false);
      expect((await run(s, { resume: true })).outcome.reason).toBe(passed);
      const asked = calls("verify").map((r) => contextOf(r).judge);
      expect(asked).toEqual([undefined, ["G7"], ["G7"], ["G7"]]);
      expect(inspections(s)).toEqual([
        "final/appraisal",
        "final/appraisal/rest/again",
      ]);
      expect(
        events(attempts(s)[0]).find((e) => e.type === "inspection-restored")
          ?.data,
      ).toMatchObject({ step: "final/appraisal/rest" });
      expect(
        s.notices().filter((text) => text.includes("the final inspection")),
      ).toHaveLength(1);
    });

    it("puts the worktree back once for both, and stops the build the next time", async () => {
      let n = 0;
      const { agent, calls } = scripted({
        omits: () => ["G7"],
        hook(request) {
          // The first inspection's first run, and the second one's.
          if (request.stage === "verify" && [0, 2].includes(n++))
            fs.writeFileSync(
              path.join(String(request.options.cwd), "left.txt"),
              "left\n",
            );
        },
      });
      const s = await setup(agent);
      expect((await run(s)).outcome.reason).toMatch(
        /^Final acceptance stopped: manual recovery required: verify: candidate changed \(left\.txt\)/,
      );
      expect(calls("verify")).toHaveLength(3);
      expect(inspections(s)).toEqual(["final/appraisal/again"]);
    });

    it("waits out an outage of the second one, and asks it again", async () => {
      let out = true;
      const { agent, calls } = scripted({
        omits: (run) => (run === 0 ? ["G7"] : []),
        hook(request, context) {
          if (request.stage !== "verify" || !context.judge || !out) return;
          out = false;
          throw new AgentOutage("overloaded", "certain");
        },
      });
      const s = await setup(agent);
      const pause = vi.fn<Pause>(async () => {});
      const executor = new LoopExecutor(s.pi, {
        ...{ agent: scriptRunner(agent), pause },
        preflight: async () => {},
      });
      const loop = await executor.start(s.ctx, s.repo, s.key);
      expect((await loop.done).reason).toBe(passed);
      expect(pause).toHaveBeenCalledTimes(1);
      expect(calls("verify").map((r) => contextOf(r).judge)).toEqual([
        undefined,
        ["G7"],
        ["G7"],
      ]);
    });
  });

  it("checks an ad-hoc phase's own rows, not an interrupted final acceptance's, before it is written", async () => {
    const { s, agent } = await interruptedVerification();
    const rows: string[][] = [];
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight: async (_ctx, manifest) => {
        rows.push(Object.keys(manifest.options.models).sort());
        throw new Error("no implementer");
      },
    });
    await expect(
      executor.start(s.ctx, s.repo, s.key, {
        adHoc: notesPhase(),
      }),
    ).rejects.toThrow("no implementer");
    expect(rows).toEqual([["code-review", "implement", "verify"]]);
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
  });

  it("stops now at the next checkpoint and resumes the phase from its last completed step", async () => {
    const { agent, calls, interrupt } = interruptAt("code-review");
    const s = await setup(agent);
    const outcome = await interrupt(s.executor.start(s.ctx, s.repo, s.key));
    expect(outcome.reason).toBe(
      "Stopped now; P1 stays active and the next /obj start resumes it",
    );
    expect(s.state("P1")).toMatchObject({ state: "active" });
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("active");
    // The next loop resumes P1: plan and implement replay from the journal.
    const resumed = await run(s);
    expect(resumed.loop.phases).toEqual(["P1", "P2"]);
    expect(resumed.outcome.done).toEqual(["P1", "P2"]);
    expect(calls("plan")).toHaveLength(0);
    expect(calls("implement", "P1")).toHaveLength(1);
    expect(calls("code-review", "P1")).toHaveLength(2);
    expect(latestAttempt(s.repo, s.key, "P1")).toMatch(/loop\/P1\/1$/);
    expect(
      git(s.worktree, "show", "--format=%s", "-s", s.state("P1")?.commit ?? ""),
    ).toBe("feat: Create a");
  });

  it("preserves edits added after an interrupted writer without staging them", async () => {
    let loop: ActiveLoop | undefined;
    const { agent } = scripted({
      hook: (request) => {
        if (request.stage !== "implement") return;
        fs.writeFileSync(
          path.join(String(request.options.cwd), "a.txt"),
          "partial",
        );
        loop?.stop("now");
        throw new Error("interrupted");
      },
    });
    const s = await setup(agent);
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    const file = path.join(s.worktree, "personal.txt");
    fs.writeFileSync(file, "mine");
    expect(await refusal(s, { until: "P1" })).toContain("Edits changed");
    expect(git(s.worktree, "diff", "--cached", "--name-only")).toBe("");
    expect(fs.readFileSync(file, "utf8")).toBe("mine");
    expect(s.state("P1")?.state).toBe("active");
  });
  it.each(["a stop", "a crash of Orca", "its own failures"])(
    "has the implementer finish a turn that %s cut off, before anything is reviewed, and never again",
    async (what) => {
      let loop: ActiveLoop | undefined;
      let turns = 0;
      let left = "";
      const cut = what === "its own failures" ? 2 : 1;
      const { agent, calls } = scripted({
        hook: (request) => {
          const file = path.join(String(request.options.cwd), "a.txt");
          if (
            request.stage === "code-review" &&
            calls("code-review").length < 2
          ) {
            loop?.stop("now");
            throw new Error("killed");
          }
          if (request.stage !== "implement") return undefined;
          left = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
          if (++turns > cut) return undefined;
          fs.writeFileSync(file, "half done\n");
          if (what === "a crash of Orca")
            // What an orderly end tells is not told: see below.
            fs.cpSync(attempt(), dead, {
              recursive: true,
              filter: (name) => path.basename(name) !== "owner",
            });
          if (what !== "its own failures") loop?.stop("now");
          throw new Error("killed");
        },
      });
      const s = await setup(agent);
      const attempt = () => latestAttempt(s.repo, s.key, "P1") as string;
      const dead = path.join(s.repo.storage, "dead");
      const start = async () => {
        loop = await s.executor.start(s.ctx, s.repo, s.key, {
          until: "P1",
          resume: true,
        });
        return loop.done;
      };
      await start();
      expect(s.state("P1")?.state).toBe("active");
      if (what === "a crash of Orca") {
        const directory = attempt();
        fs.rmSync(directory, { recursive: true });
        fs.renameSync(dead, directory);
        expect(events(directory).at(-1)?.type).toBe("stage");
      }
      // Stopped again in the review of what it finished.
      await start();
      expect(turns).toBe(cut + 1);
      expect(left).toBe("half done\n");
      const { prompt } = calls("implement", "P1")[cut];
      expect(prompt).toContain("# Implement phase P1");
      expect(prompt).toContain("Continue partial work.");
      expect(contextOf(calls("code-review", "P1")[0]).diff).not.toContain(
        "half done",
      );
      // That turn completed: the next build goes on from there.
      expect((await start()).done).toEqual(["P1"]);
      expect(turns).toBe(cut + 1);
      expect(git(s.worktree, "show", `${s.state("P1")?.commit}:a.txt`)).toBe(
        "P1",
      );
    },
  );

  it("stages a deleted file again in a later round", async () => {
    const { agent } = scripted({
      review: (key, round) => (key === "P1" && round === 0 ? [high()] : []),
      hook: (request) => {
        if (request.stage !== "implement") return undefined;
        const cwd = String(request.options.cwd);
        fs.writeFileSync(path.join(cwd, "a.txt"), "P1\n");
        fs.rmSync(path.join(cwd, "README.md"));
        return {
          message: "feat: Create a",
          summary: "Wrote it",
          status: "done",
          questions: [],
          declines: [],
          readings: [],
        };
      },
    });
    const s = await setup(agent);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    const commit = s.state("P1")?.commit ?? "";
    expect(
      git(s.worktree, "show", "--name-status", "--format=", commit).split("\n"),
    ).toEqual(["D\tREADME.md", "A\ta.txt"]);
  });

  describe("a phase that deletes a file", () => {
    /** Its implementer writes a.txt and deletes README.md; its reviewer may fail. */
    const deleting = (failing = () => false) =>
      scripted({
        hook: (request) => {
          if (request.stage === "code-review" && failing())
            throw new Error("no answer");
          if (request.stage !== "implement") return undefined;
          const cwd = String(request.options.cwd);
          fs.writeFileSync(path.join(cwd, "a.txt"), "P1\n");
          fs.rmSync(path.join(cwd, "README.md"));
          return {
            message: "feat: Create a",
            summary: "Wrote it",
            status: "done",
            questions: [],
            declines: [],
            readings: [],
          };
        },
      });

    it("shows its reviewer the file's name, never its content", async () => {
      const { agent, calls } = deleting();
      const s = await setup(agent);
      const base = git(s.worktree, "rev-parse", "HEAD");
      const held = git(s.worktree, "show", "HEAD:README.md");
      expect(held).not.toBe("");
      await run(s, { until: "P1" });
      const [{ prompt }] = calls("code-review", "P1");
      expect(prompt).toContain(
        "diff --git a/README.md b/README.md\ndeleted file",
      );
      for (const line of held.split("\n").filter(Boolean))
        expect(prompt).not.toContain(`\n-${line}`);
      expect(prompt).toContain(`git show ${base}:<file>`);
      // What the change writes is still there in full.
      expect(prompt).toContain("\n+P1");
    });

    it("goes on where an older Orca asked for its review with the whole content", async () => {
      let failing = true;
      const { agent, calls } = deleting(() => failing);
      const s = await setup(agent);
      expect((await run(s, { until: "P1" })).outcome.reason).toContain(
        "no answer",
      );
      // The journal as that Orca left it: another step name, another diff.
      const attempt = latestAttempt(s.repo, s.key, "P1") ?? "";
      const journals = fs
        .readdirSync(path.join(attempt, "workflow"), {
          recursive: true,
          encoding: "utf8",
        })
        .filter((file) => file.endsWith(".jsonl"))
        .map((file) => path.join(attempt, "workflow", file));
      let asked = 0;
      for (const file of journals) {
        const older = fs
          .readFileSync(file, "utf8")
          .split("\n")
          .map((line) =>
            line
              ? JSON.stringify(
                  JSON.parse(line, (name, value) => {
                    if (name !== "diff" || typeof value !== "string")
                      return typeof value === "string"
                        ? value.replace("/deleted-by-name/", "/")
                        : value;
                    asked++;
                    return `${value}\n-# all that README.md held`;
                  }),
                )
              : line,
          );
        fs.writeFileSync(file, older.join("\n"));
      }
      expect(asked).toBeGreaterThan(0);

      failing = false;
      const { outcome } = await run(s, { resume: true, until: "P1" });
      expect(outcome.done).toEqual(["P1"]);
      expect(calls("implement", "P1")).toHaveLength(1);
      expect(calls("code-review", "P1").at(-1)?.prompt).not.toContain(
        "all that README.md held",
      );
    });
  });

  it("waits for a decision no longer than the build, asks anew what has none, and tells and records each once", async () => {
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    const start = () => s.executor.start(s.ctx, s.repo, s.key, { until: "P1" });
    const loop = await start();
    await vi.waitFor(() => expect(s.judge.choose).toHaveBeenCalledOnce());
    const asked = s.decisions.pending(s.key);
    expect(asked).toEqual({
      id: expect.any(String),
      phase: "P1",
      title: "P1 Create a · round 1: the review rounds stalled",
      reason: expect.stringContaining("The review blocks on: F1 (high"),
      findings: [expect.objectContaining({ id: "F1" })],
      options: [
        expect.objectContaining({ id: "repair" }),
        expect.objectContaining({ id: "decline", needs: ["F1"] }),
        expect.objectContaining({ id: "commit" }),
        expect.objectContaining({ id: "aside" }),
      ],
    });
    // Whoever looks reads what goes on.
    expect(buildOf(s.repo, s.key)).toMatchObject({ decides: true });
    loop.stop("now");
    expect((await loop.done).reason).toContain("P1 stays active");
    expect(s.decisions.pending(s.key)).toBeUndefined();
    expect(journal(s, "decision-made")).toEqual([]);

    // The same question. This time the build ends once its decision is saved.
    s.judge.choose = vi.fn(async () => "decline");
    s.judge.why = "It is meant so";
    const save = objectiveStore.saveDecision;
    const failing = vi
      .spyOn(objectiveStore, "saveDecision")
      .mockImplementationOnce((...args) => {
        save(...args);
        throw new Error("no disk");
      });
    expect((await (await start()).done).reason).toContain("no disk");
    failing.mockRestore();
    // Saved, and not told yet. This time the build ends right after the line.
    const told = () =>
      s
        .notices()
        .filter((line) => /^D\d+ · P1( · changes behavior)?: /.test(line));
    expect(told()).toEqual([]);
    s.pi.appendEntry.mockImplementation((_type, data) => {
      if (
        /^D\d+ · P1( · changes behavior)?: /.test(
          (data as { text: string }).text,
        )
      )
        throw new Error("gone");
    });
    expect((await (await start()).done).reason).toContain("gone");
    s.pi.appendEntry.mockImplementation(() => {});
    expect(told()).toHaveLength(1);
    const [id, ...again] = journal(s, "decision-asked").map(
      (e) => (e.data as { id: string }).id,
    );
    expect(again).toEqual([id]);
    // What was decided is not asked again.
    expect((await (await start()).done).done).toEqual(["P1"]);
    expect(s.judge.choose).toHaveBeenCalledOnce();
    expect(told()).toEqual([
      expect.stringMatching(
        /^D\d+ · P1: Decline F1 \(.+: .+\) · It is meant so$/,
      ),
    ]);
    expect(journal(s, "decision-made").map((e) => e.data)).toEqual([
      {
        id,
        option: "decline",
        finding: "F1",
        reason: "It is meant so",
        behavior: false,
        by: "conversation",
      },
    ]);
    expect(
      loadDecisions(s.repo, s.key).filter((d) => d.answer === id),
    ).toMatchObject([
      {
        state: "decided",
        decision: expect.stringMatching(/^Decline F1 \(/),
        why: "It is meant so",
        own: {
          by: "conversation",
          behavior: false,
          instead: [
            expect.stringMatching(/^Repair/),
            expect.stringMatching(/^Commit anyway/),
            expect.stringMatching(/^Set the phase aside/),
          ],
        },
      },
    ]);
    expect(calls("repair", "P1")).toHaveLength(1);
  });

  it("goes on by itself without a conversation, says so in one line, and never asks the user", async () => {
    const { agent, calls } = scripted({
      // It disputes F1 for as long as it may, and the review never lets go.
      review: () => [{ ...high(), rebuttal: "It is wrong" }],
      repair: (_key, round) => `repair ${round}\n`,
      declines: (_key, round) =>
        round === 3 ? [{ finding: "F1", reason: "It is right" }] : [],
    });
    const s = await setup(agent);
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight: async () => {},
    });
    const loop = await executor.start(s.ctx, s.repo, s.key, { until: "P1" });
    expect((await loop.done).done).toEqual(["P1"]);
    expect(calls("code-review", "P1")).toHaveLength(5);
    const made = journal(s, "decision-made").map(
      (e) => e.data as { option: string; by: string },
    );
    expect(made.map((m) => m.option)).toEqual([
      "repair",
      "repair",
      "repair",
      "agree",
    ]);
    expect(made.every((m) => m.by === "default")).toBe(true);
    const told = s
      .notices()
      .filter((line) => /^D\d+ · P1( · changes behavior)?: /.test(line));
    expect(told).toHaveLength(4);
    expect(told[3]).toMatch(
      /^D\d+ · P1: Decline F1 \(.+\), which stays listed as open · By default, as there is no conversation: no round is left to fix it, so it stays open\. The repair's reason: It is right$/,
    );
    // Settled for the build, but not left out of its report.
    expect(
      loadReport(s.repo, s.key).phases[0].unresolved.map((f) => f.id),
    ).toEqual(["F1"]);
    // It was critical or high, so nobody may take the phase for verified.
    expect(loadReport(s.repo, s.key).deliverable).toMatchObject({
      state: "unverified",
      why: "committed with F1 open, which the repair disputed",
    });
  });

  it.each([
    ["a phase check", { lint: "! test -f a.txt" }, undefined, []],
    [
      "a final check",
      { e2e: "! test -f a.txt" },
      "e2e",
      ["bash", "-c", "! test -f a.txt"],
    ],
    [
      "a copy of a final check",
      { e2e: "! test -f a.txt" },
      "A1",
      ["bash", "-c", "! test -f a.txt"],
    ],
    [
      "a final check without its shell",
      { e2e: "grep -q never a.txt" },
      "A1",
      ["grep", "-q", "never", "a.txt"],
    ],
  ])(
    "sets the phase aside by default when %s of the project went red with it, and accepts nothing",
    async (_what, checks, id, [command = "", ...args]) => {
      const { agent } = scripted({ hook: idleRepair("Could not fix it") });
      const s = await setup(agent, { ...checks, plan: !id });
      if (id) {
        // The phase has it among its own acceptance.
        const acceptance = [{ id, command, args, timeout: 10000 }];
        const plan = draft([phase(1, { acceptance }), phase(2)]);
        installPlan(s.repo, s.key, saveProposal(s.repo, s.key, plan).number);
      }
      const executor = new LoopExecutor(s.pi, {
        agent: scriptRunner(agent),
        preflight: async () => {},
      });
      const loop = await executor.start(s.ctx, s.repo, s.key, {
        until: "P1",
      });
      expect((await loop.done).done).toEqual([]);
      expect(s.state("P1")?.state).toBe("blocked");
      expect(loadRecords(s.repo, s.key).baseline).toEqual([]);
      const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
      expect(open).toMatchObject({
        source: "P1 round 1 (check)",
        options: [],
        own: { by: "default" },
      });
      expect(open?.why).toContain("no other way on is safe");
    },
  );

  it("takes a ruling after it was told to stop after the phase", async () => {
    const { agent } = scripted({
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    let loop: ActiveLoop | undefined;
    s.judge.choose = answer((_title, ids) => {
      loop?.stop("after");
      return ids.find((id) => id === "commit");
    });
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    expect((await loop.done).done).toEqual(["P1"]);
    expect(journal(s, "ruling")).toHaveLength(1);
  });

  it("records no ruling on a worktree that changed since it was asked", async () => {
    const { agent } = scripted({
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    const file = path.join(s.worktree, "a.txt");
    let edited = "";
    s.judge.choose = answer((_title, ids) => {
      if (!edited) {
        edited = fs.readFileSync(file, "utf8");
        fs.writeFileSync(file, "by hand\n");
      }
      return ids.find((id) => id === "commit");
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.reason).toContain("Decision: candidate changed (a.txt)");
    expect(journal(s, "decision-made")).toEqual([]);
    expect(journal(s, "ruling")).toEqual([]);
    expect(s.state("P1")?.state).toBe("active");
    fs.writeFileSync(file, edited);
    expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
  });

  it.each([
    ["a stalled review", /stalled/, 2, () => []],
    [
      "a repair's decline",
      /disputes|decline/,
      1,
      () => [{ finding: "F1", reason: "It is right" }],
    ],
  ])(
    "decides on %s only on the tree that it was about, also after a stop",
    async (_what, title, rounds, declines) => {
      const { agent } = scripted({
        review: (key, round) =>
          key === "P1" && round < rounds ? [high()] : [],
        declines,
      });
      const s = await setup(agent);
      const waits = vi.fn(async () => undefined);
      s.judge.choose = waits;
      const loop = await s.executor.start(s.ctx, s.repo, s.key, {
        until: "P1",
      });
      await vi.waitFor(() => expect(waits).toHaveBeenCalledOnce());
      loop.stop("now");
      await loop.done;
      const file = path.join(s.worktree, "a.txt");
      const before = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, "by hand\n");
      const asked = vi.fn(
        answer((_title, ids) =>
          ids.find((id) => ["commit", "agree"].includes(id)),
        ),
      );
      s.judge.choose = asked;
      const { outcome } = await run(s, { until: "P1" });
      expect(outcome.reason).toContain("candidate changed (a.txt)");
      expect(asked).not.toHaveBeenCalled();
      expect(s.state("P1")?.state).toBe("active");
      fs.writeFileSync(file, before);
      expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
      expect(asked).toHaveBeenCalledOnce();
      expect(asked.mock.calls[0][0]).toMatch(title);
    },
  );

  it.each([
    ["the build's lock is another's", executorLock, "This build lost its lock"],
    [
      "the objective is another's",
      sessionLock,
      "is owned by another Pi session",
    ],
    [
      "the objective is nobody's",
      sessionLock,
      "is not this session's any more",
    ],
  ])("records no decision once %s", async (what, of, why) => {
    const { agent } = scripted({
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    const lock = of(s.repo, s.key);
    let other: ReturnType<typeof acquireOwnership> | undefined;
    s.judge.choose = answer((_title, ids) => {
      fs.rmSync(lock, { recursive: true });
      if (!what.includes("nobody")) other = acquireOwnership(lock);
      return ids.find((id) => id === "commit");
    });
    const { outcome } = await run(s, { until: "P1" });
    other?.release();
    expect(outcome.reason).toContain(why);
    expect(outcome.reason).toContain("othing was recorded");
    expect(journal(s, "decision-asked")).toHaveLength(1);
    expect(journal(s, "decision-made")).toEqual([]);
    expect(loadDecisions(s.repo, s.key)).toHaveLength(1);
  });

  it("asks when a finding a repair was handed is back, and continues one round at a time", async () => {
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round < 3 ? [high()] : []),
      repair: (_key, round) => `repair ${round}\n`,
    });
    const s = await setup(agent);
    const asked: string[][] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push([title, ...ids]);
      return ids[0];
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    // The second review brings F1 back, and so does the third: each asks.
    expect(asked).toHaveLength(2);
    expect(asked[0][0]).toMatch(
      /^P1 Create a · round 1: the review rounds stalled\nA finding an earlier repair was handed is back: F1\. The review blocks on: F1 \(high/,
    );
    expect(asked[0].slice(1)).toEqual(["repair", "decline", "commit", "aside"]);
    expect(asked[1][0]).toMatch(/· round 2: the review rounds stalled\n/);
    expect(calls("repair", "P1")).toHaveLength(3);
    const ruling = loadDecisions(s.repo, s.key).find(
      (d) => d.source === "P1 round 1 (stall)",
    );
    expect(ruling).toMatchObject({
      state: "decided",
      decision: "Repair: one more round",
    });
    expect(journal(s, "ruling").map((e) => e.data)).toEqual([
      expect.objectContaining({ stop: "round-1", kind: "stall" }),
      expect.objectContaining({ stop: "round-2", kind: "stall" }),
    ]);
    const entry = loadReport(s.repo, s.key).phases[0];
    expect(entry).toMatchObject({ rounds: 4, repairs: 3 });
    expect(entry.decisions).toContain(ruling?.id);
    expect(loadReport(s.repo, s.key).deliverable.state).toBe("verified");
  });

  it("repairs four new blocking findings unasked and commits with a low finding on the fifth review", async () => {
    const { agent, calls } = scripted({
      review: (_key, n) =>
        n < 4 ? [high(`F${n + 1}`)] : [{ ...high("F5"), severity: "low" }],
      repair: (_key, n) => `repair ${n}\n`,
    });
    const s = await setup(agent);
    s.judge.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.judge.choose).not.toHaveBeenCalled();
    expect(calls("repair", "P1")).toHaveLength(4);
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(5);
    expect(reviews[3].prompt).toContain(
      "Give a new finding an ID none of these used: F1, F2, F3.",
    );
    const entry = loadReport(s.repo, s.key).phases[0];
    expect(entry).toMatchObject({ rounds: 5, repairs: 4 });
    expect(entry.unresolved.map((f) => f.id)).toEqual(["F5"]);
  });

  it("stops a still-blocking fifth review without offering another repair", async () => {
    const { agent, calls } = scripted({
      review: (_key, n) => [high(`F${n + 1}`)],
      repair: (_key, n) => String(n),
    });
    const s = await setup(agent);
    const choices: string[][] = [];
    s.judge.choose = answer((_title, ids) => {
      choices.push(ids);
      return ids.find((id) => id === "aside");
    });
    await run(s, { until: "P1" });
    expect(choices).toHaveLength(1);
    expect(choices[0].some((id) => id === "repair")).toBe(false);
    expect(calls("code-review", "P1")).toHaveLength(5);
    expect(s.state("P1")?.state).toBe("blocked");
  });
  it("credits an earlier objective commit only after the later phase checks pass", async () => {
    const { agent } = scripted({
      hook: (request, context) => {
        if (request.stage === "implement" && itemOf(context) === "P1")
          fs.writeFileSync(
            path.join(String(request.options.cwd), "b.txt"),
            "P2\n",
          );
      },
    });
    const s = await setup(agent);
    const result = await run(s);
    expect(result.outcome.done).toEqual(["P1", "P2"]);
    expect(s.state("P2")?.commit).toBe(s.state("P1")?.commit);
    expect(git(s.worktree, "rev-list", "--count", "main..HEAD")).toBe("1");
  });

  it("asks when a review blocks on more findings than the one before", async () => {
    const { agent, calls } = scripted({
      review: (key, round) =>
        key !== "P1"
          ? []
          : round === 0
            ? [high("F1")]
            : round === 1
              ? [high("F2"), high("F3")]
              : [],
      repair: (_key, round) => `repair ${round}\n`,
    });
    const s = await setup(agent);
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids[0];
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(
      "round 1: the review rounds stalled\nThe review blocks on more findings than the one before: 2, up from 1. The review blocks on: F2 (high",
    );
    expect(calls("repair", "P1")).toHaveLength(2);
  });

  it("ends on the minor pass: medium and low findings get one repair that no review follows", async () => {
    const medium = { ...high("F2"), severity: "medium" as const };
    const low = { ...high("F3"), severity: "low" as const };
    const { agent, calls } = scripted({
      // A fresh reviewer would find a new high in whatever it is shown.
      review: (key, round) =>
        key !== "P1"
          ? []
          : round === 0
            ? [high(), medium]
            : round === 1
              ? [low]
              : [high("F9")],
      repair: (_key, round) => `repair ${round}\n`,
    });
    const s = await setup(agent);
    s.judge.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.judge.choose).not.toHaveBeenCalled();
    // The medium rode along with the high; the low earned the minor pass.
    const repairs = calls("repair", "P1");
    expect(repairs).toHaveLength(2);
    expect(
      contextOf(repairs[0]).review.findings.map((f: Finding) => f.id),
    ).toEqual(["F1", "F2"]);
    expect(repairs[0].prompt).not.toContain("## No review follows");
    expect(
      contextOf(repairs[1]).review.findings.map((f: Finding) => f.id),
    ).toEqual(["F3"]);
    expect(repairs[1].prompt).toContain("## No review follows");
    expect(calls("code-review", "P1")).toHaveLength(2);
    // The commit holds the minor pass's edits, checked and unreviewed.
    expect(git(s.worktree, "show", `${s.state("P1")?.commit}:a.txt`)).toBe(
      "repair 1",
    );
    expect(journal(s, "review").map((e) => e.data)).toEqual([
      expect.objectContaining({ round: 0 }),
      expect.objectContaining({ round: 1 }),
      expect.objectContaining({ round: 2, unreviewed: true, findings: [] }),
    ]);
    const entry = loadReport(s.repo, s.key).phases[0];
    expect(entry).toMatchObject({ rounds: 2, repairs: 2 });
    expect(entry.unresolved.map((f) => f.id)).toEqual(["F3"]);
    expect(entry.checks.every((c) => c.passed)).toBe(true);
    expect(loadReport(s.repo, s.key).deliverable.state).toBe("verified");
  });

  it("repairs the checks a minor pass broke without a review, and asks when they stay red", async () => {
    const medium = { ...high("F2"), severity: "medium" as const };
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round === 0 ? [medium] : []),
      // The minor pass breaks lint, the next repair does not mend it, the
      // one the user asks for does.
      repair: (_key, round) => (round < 2 ? `broken ${round}\n` : "P1\n"),
    });
    const s = await setup(agent, { lint: "! grep -q broken a.txt" });
    const asked: string[][] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push([title, ...ids]);
      return ids[0];
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(calls("code-review", "P1")).toHaveLength(1);
    const repairs = calls("repair", "P1");
    expect(repairs).toHaveLength(3);
    for (const repair of repairs)
      expect(repair.prompt).toContain("## No review follows");
    expect(repairs[1].prompt).toContain("## Failed checks");
    expect(contextOf(repairs[1]).review.findings).toEqual([]);
    // Red again after a repair that had it to fix: the user's to rule on.
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toContain(
      "round 2: a check fails again\nThe checks are still red after a repair that had failing checks to fix: check lint failed again",
    );
    expect(asked[0].slice(1)).toEqual(["repair", "carry", "aside"]);
    expect(git(s.worktree, "show", `${s.state("P1")?.commit}:a.txt`)).toBe(
      "P1",
    );
    expect(loadReport(s.repo, s.key).phases[0]).toMatchObject({ rounds: 1 });
  });

  it("resumes after a minor pass without asking a reviewer", async () => {
    let loop: ActiveLoop | undefined;
    let repairs = 0;
    const medium = { ...high("F2"), severity: "medium" as const };
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round === 0 ? [medium] : []),
      repair: (_key, round) => (round < 1 ? "broken\n" : "P1\n"),
      // The session ends in the repair of the check the minor pass broke.
      hook: (request) => {
        if (request.stage === "repair" && ++repairs === 2) {
          loop?.stop("now");
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent, { lint: "! grep -q broken a.txt" });
    s.judge.choose = vi.fn(async () => undefined);
    loop = await s.executor.start(s.ctx, s.repo, s.key, { until: "P1" });
    await loop.done;
    expect(s.state("P1")?.state).toBe("active");
    const resumed = await run(s, { until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    expect(s.judge.choose).not.toHaveBeenCalled();
    expect(calls("code-review", "P1")).toHaveLength(1);
    expect(calls("repair", "P1").at(-1)?.prompt).toContain(
      "## No review follows",
    );
    expect(
      journal(s, "review").map(
        (e) => (e.data as { unreviewed?: boolean }).unreviewed,
      ),
    ).toEqual([undefined, true, true]);
  });

  it("keeps check output outside every commit and links phase and final evidence", async () => {
    const { agent } = scripted();
    const s = await setup(agent, {
      lint: 'echo ok > "$ORCA_OUTPUT_DIR/result.txt"',
    });
    const result = await run(s);
    expect(result.outcome.done).toEqual(["P1", "P2"]);
    const root = objectiveDir(s.repo, s.key);
    const report = fs.readFileSync(path.join(root, "report.md"), "utf8");
    const links = [...report.matchAll(/\[lint output\]\(<([^>]+)>\)/g)];
    expect(links).toHaveLength(3);
    for (const link of links)
      expect(
        fs.readFileSync(path.join(root, link[1], "result.txt"), "utf8"),
      ).toBe("ok\n");
    expect(
      git(s.worktree, "log", "--format=", "--name-only", "main..HEAD"),
    ).not.toContain("result.txt");
    expect(git(s.worktree, "status", "--porcelain")).toBe("");
  });
  it("asks when a check is red again after its repair, though the tree changed", async () => {
    const { agent, calls } = scripted({
      repair: (_key, round) => (round < 2 ? `broken ${round}\n` : "P1\n"),
      hook: (request) => {
        if (request.stage !== "implement") return undefined;
        const cwd = String(request.options.cwd);
        const { item } = contextOf(request);
        if (item.id !== "P1") return undefined;
        fs.writeFileSync(path.join(cwd, "a.txt"), "broken\n");
        return {
          message: "feat: Create a",
          summary: "Wrote it",
          status: "done",
          questions: [],
          declines: [],
          readings: [],
        };
      },
    });
    const s = await setup(agent, { lint: "! grep -q broken a.txt" });
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids[0];
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    // The first failure is repaired unasked; every one after it asks.
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain("round 1: a check fails again");
    expect(asked[1]).toContain("round 2: a check fails again");
    // What the user reads of it has none of the build's own words.
    expect(
      loadDecisions(s.repo, s.key).flatMap((d) => (d.own ? [d.question] : [])),
    ).toEqual([
      "The check lint is red after 1 repair",
      "The check lint is red after 2 repairs",
    ]);
    expect(calls("repair", "P1")).toHaveLength(3);
    expect(calls("code-review", "P1")).toHaveLength(4);
  });

  it.each([
    // Written before attempts had a generation.
    [
      undefined,
      /started by an older Orca, whose records this version cannot continue\. Finish it with the last version that can \(commit 3f08e63\)/,
    ],
    // The generation before rows froze a harness.
    [
      1,
      /started by an older Orca, whose records this version cannot continue\. Finish it with the last version that can \(commit 2d7f11c\)/,
    ],
    // The generation whose phases froze a `repair` row and spawned a fresh
    // repair agent each round.
    [
      2,
      /started by an older Orca, whose records this version cannot continue\. Finish it with the last version that can \(commit 19a1c33\)/,
    ],
    // The generation whose items carried no design points.
    [
      3,
      /started by an older Orca, whose records this version cannot continue\. Finish it with the last version that can \(commit 29488dc\)/,
    ],
    // The generation whose final acceptance froze no intent beside its spec.
    [
      4,
      /started by an older Orca, whose records this version cannot continue\. Finish it with the last version that can \(commit e218a76\)/,
    ],
    // The generation that froze the reviewer's row as `review`.
    [
      5,
      /started by an older Orca, whose records this version cannot continue\. Finish it with the last version that can \(commit 2dc5b72\)/,
    ],
    // The generation whose rounds did not say which red checks gated them.
    [
      6,
      /started by an older Orca, whose records this version cannot continue\. Finish it with the last version that can \(commit 36c55cc\)/,
    ],
    // The generation that joined a check's arguments by spaces in what its
    // steps journaled, and ran each final check once.
    [
      7,
      /started by an older Orca, whose records this version cannot continue\. Finish it with the last version that can \(commit b40a61f\)/,
    ],
    // The generation whose inspector had no verdict to give on a constraint.
    [
      8,
      /started by an older Orca, whose records this version cannot continue\. Finish it with the last version that can \(commit c09addc\)/,
    ],
    [999, /started by a newer Orca.*update Orca, then run \/obj start/],
  ])(
    "refuses incompatible generation %s before touching an active attempt",
    async (generation, message) => {
      const { agent } = scripted({
        hook(request) {
          if (request.stage === "code-review") throw new Error("offline");
        },
      });
      const s = await setup(agent);
      await run(s);
      const dir = latestAttempt(s.repo, s.key, "P1") ?? "";
      const file = path.join(dir, "contract.json");
      const value = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify({ ...value, generation }));
      // The manifest as that generation wrote it: every row, none with a
      // harness. It is refused by its generation, never read as corrupt.
      const manifestFile = path.join(dir, "manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
      manifest.options.models = Object.fromEntries(
        [
          "research",
          "spec",
          "reconcile",
          "implement",
          "review",
          "repair",
          "verify",
        ].map((stage) => [stage, { model: "fake/model", thinking: "off" }]),
      );
      fs.writeFileSync(manifestFile, JSON.stringify(manifest));
      const before = events(dir).length;
      const journaled = journalEvents(s.repo, s.key).length;
      const files = fs.readdirSync(dir).sort();
      await expect(run(s, { resume: true })).rejects.toThrow(message);
      // Nothing was written: not the attempt, not the objective's journal.
      expect(events(dir)).toHaveLength(before);
      expect(journalEvents(s.repo, s.key)).toHaveLength(journaled);
      expect(fs.readdirSync(dir).sort()).toEqual(files);
      expect(JSON.parse(fs.readFileSync(manifestFile, "utf8"))).toEqual(
        manifest,
      );
      expect(s.state("P1")?.state).toBe("active");
    },
  );
  it("repairs a finding placed in the plan inside the phase, beyond its expected files, without a ruling", async () => {
    const { agent, calls } = scripted({
      review: (key, round) =>
        key === "P1" && round === 0
          ? [
              {
                ...high(),
                location: "c.txt:1",
                rationale: "c.txt still expects the old content",
                fixLocation: "plan-approach",
              },
            ]
          : [],
      hook: (request) => {
        if (request.stage !== "repair") return undefined;
        fs.writeFileSync(path.join(String(request.options.cwd), "c.txt"), "a");
        return {
          message: "feat: Create a",
          summary: "Updated c.txt",
          status: "done",
          questions: [],
          declines: [],
          readings: [],
        };
      },
    });
    const s = await setup(agent);
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids[0];
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(asked).toEqual([]);
    // Every prompt says the phase owns nothing; the repair gets the finding.
    const [implement] = calls("implement", "P1");
    const [review] = calls("code-review", "P1");
    const [repair] = calls("repair", "P1");
    for (const request of [implement, review, repair]) {
      expect(request.prompt).toContain("No files are owned exclusively");
      expect(request.prompt).toContain("a guide, not a fence");
      expect(request.prompt).not.toContain("out of contract");
      expect(request.prompt).not.toContain("which own their files");
    }
    expect(review.prompt).toContain("## Where a fix belongs");
    expect(repair.prompt).toContain("F1 (high, open) at c.txt:1");
    const commit = s.state("P1")?.commit ?? "";
    expect(
      git(s.worktree, "show", "--name-only", "--format=", commit).split("\n"),
    ).toEqual(["a.txt", "c.txt"]);
  });

  it("reports a finding routed to another item as a follow-up and never gates on it", async () => {
    const { agent, calls } = scripted({
      review: (key, round) =>
        key === "P1" && round === 0
          ? [{ ...high("F2"), fixLocation: "another-item" }]
          : [],
    });
    const s = await setup(agent);
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids[0];
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(asked).toEqual([]);
    expect(calls("repair", "P1")).toHaveLength(0);
    expect(loadReport(s.repo, s.key).phases[0].unresolved).toEqual([
      expect.objectContaining({ id: "F2", fixLocation: "another-item" }),
    ]);
  });

  it("keeps each review's request in a file of the attempt, but for the diff", async () => {
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round < 1 ? [high()] : []),
      repair: () => "repaired\n",
    });
    const s = await setup(agent);
    await run(s, { until: "P1" });
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(2);
    for (const [round, { prompt, instructions }] of reviews.entries()) {
      const file = /is also in `([^`]+)`/.exec(prompt)?.[1] ?? "";
      expect(path.basename(file)).toBe(`P1-review-round-${round}.md`);
      expect(path.basename(path.dirname(file))).toBe("request");
      // Where a summary of the session does not take it.
      expect(instructions).toBe(rereadRequest(file));
      expect(instructions).toContain(
        `may have its context summarized on the way. Where that happened\nto you, read \`${file}\`\nagain before you answer`,
      );
      const kept = fs.readFileSync(file, "utf8");
      expect(prompt).toContain("```diff");
      expect(kept).not.toContain("```diff");
      expect(kept).toContain(
        prompt.slice(
          prompt.indexOf("## Commit message"),
          prompt.indexOf("\n\nAll of this request but the diff"),
        ),
      );
      expect(kept.includes("## Previous findings")).toBe(round === 1);
    }
  });

  it("declines a disputed finding with a reason, which settles it", async () => {
    const { agent, calls } = scripted({
      // The repair leaves the tree as it was; the review repeats F1 once more.
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = answer((_title, ids) =>
      ids.find((id) => id === "decline"),
    );
    s.judge.why = "a.txt holds its id on purpose";
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    // Nothing else was open: the reviewed tree is committed, and no reviewer
    // is asked about it again.
    expect(calls("repair", "P1")).toHaveLength(1);
    expect(calls("code-review", "P1")).toHaveLength(2);
    expect(
      loadDecisions(s.repo, s.key).find(
        (d) => d.source === "P1 round 1 (stall)",
      ),
    ).toMatchObject({
      state: "decided",
      decision: expect.stringMatching(/^Decline F1 \(/),
      why: "a.txt holds its id on purpose",
    });
    expect(loadReport(s.repo, s.key).phases[0].declines).toEqual([
      { finding: "F1", reason: "a.txt holds its id on purpose" },
    ]);
  });

  it("repairs what a decline leaves open, and has that reviewed", async () => {
    const minor: Finding = { ...high("F2"), severity: "medium" };
    const { agent, calls } = scripted({
      review: (key, round) =>
        key === "P1" && round < 2 ? [high(), minor] : [],
    });
    const s = await setup(agent);
    s.judge.choose = answer((_title, ids) =>
      ids.find((id) => id === "decline"),
    );
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    const repairs = calls("repair", "P1");
    expect(
      repairs.map((r) =>
        contextOf(r).review.findings.map((f: Finding) => f.id),
      ),
    ).toEqual([["F1", "F2"], ["F2"]]);
    expect(repairs[1].prompt).not.toContain("## No review follows");
    expect(calls("code-review", "P1")).toHaveLength(3);
  });

  it("finishes the round that an Orca from before began after a decline", async () => {
    let loop: ActiveLoop | undefined;
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = vi.fn(async () => {
      loop?.stop("now");
      throw new Error("killed");
    });
    loop = await s.executor.start(s.ctx, s.repo, s.key, { until: "P1" });
    await loop.done;
    const directory = path.join(loopDir(s.repo, s.key), "P1", "1");
    const began = events(directory).findLast((e) => e.type === "candidate");
    event(directory, "candidate", {
      ...(began?.data as object),
      id: "P1/checks/round-2",
    });
    s.judge.choose = answer((_title, ids) =>
      ids.find((id) => id === "decline"),
    );
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(calls("repair", "P1")).toHaveLength(1);
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(3);
    expect(reviews[2].prompt).toContain("## Settled findings");
  });

  it("never gates again on a finding the user declined, however the reviewer re-raises it", async () => {
    const { agent, calls } = scripted({
      // The repair leaves the tree as it was, and the reviewer never lets go:
      // once declined, it rebuts the decline in every review. F2 keeps the
      // phase from its commit until then.
      review: (key, round) =>
        key === "P1"
          ? round < 2
            ? [high(), high("F2")]
            : [{ ...high(), rebuttal: "It is still wrong" }]
          : [],
    });
    const s = await setup(agent);
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids.find((id) => id === "decline");
    });
    s.judge.why = "a.txt holds its id on purpose";
    s.judge.finding = "F1";
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    // One ruling, and the re-raised finding reached no repair and no user.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("round 1: the review rounds stalled");
    expect(calls("repair", "P1")).toHaveLength(2);
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(3);
    // The journaled context is what it always was; the prompt tells the
    // user's decline apart, as closed rather than open to rebuttal.
    expect(contextOf(reviews[2]).declines).toEqual([
      { finding: "F1", reason: "a.txt holds its id on purpose" },
    ]);
    expect(reviews[2].prompt).toContain("## Settled findings");
    expect(reviews[2].prompt).toContain("not open to rebuttal");
    expect(reviews[2].prompt).not.toContain("## Declined by the repair stage");
    expect(reviews[2].prompt).not.toContain("F1 (high, open)");
    expect(reviews[1].prompt).not.toContain("## Settled findings");
    const entry = loadReport(s.repo, s.key).phases[0];
    expect(entry.declines).toEqual([
      { finding: "F1", reason: "a.txt holds its id on purpose" },
    ]);
    expect(entry.unresolved).toEqual([]);
    expect(loadReport(s.repo, s.key).deliverable.state).toBe("verified");
  });

  it("hands a repair and a later ruling only what the user has not declined", async () => {
    const { agent, calls } = scripted({
      // F1 comes back in every review; F2 until the fourth.
      review: (key, round) =>
        key !== "P1"
          ? []
          : [
              { ...high(), ...(round > 2 ? { rebuttal: "Still wrong" } : {}) },
              ...(round < 4 ? [high("F2")] : []),
            ],
      repair: (_key, round) => `repair ${round}\n`,
    });
    const s = await setup(agent);
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return asked.length === 1 ? ids.find((id) => id === "decline") : ids[0];
    });
    s.judge.why = "It is how it should be";
    s.judge.finding = "F1";
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    // The stall at round 1 names both; the user declines F1. The stalls at
    // rounds 2 and 3 name F2 alone, and the fifth review's F1 gates nothing.
    expect(asked).toHaveLength(3);
    expect(asked[0]).toContain("round 1: the review rounds stalled");
    expect(asked[0]).toContain("F1 (high");
    expect(asked[1]).toContain("round 2: the review rounds stalled");
    expect(asked[1]).toContain("F2 (high");
    expect(asked[1]).not.toContain("F1");
    expect(asked[2]).toContain("round 3: the review rounds stalled");
    const repairs = calls("repair", "P1");
    expect(repairs).toHaveLength(4);
    const handed = (request: (typeof repairs)[number]) =>
      contextOf(request).review.findings.map((f: Finding) => f.id);
    expect(handed(repairs[0])).toEqual(["F1", "F2"]);
    expect(handed(repairs[1])).toEqual(["F2"]);
    expect(handed(repairs[2])).toEqual(["F2"]);
    // A repair is a fresh agent: it is told what the user settled.
    expect(repairs[0].prompt).not.toContain("## Settled findings");
    expect(repairs[1].prompt).toContain("## Settled findings");
    expect(repairs[1].prompt).toContain(
      "F1 (high) at a.txt:1: Wrong content Declined: It is how it should be",
    );
    expect(handed(repairs[3])).toEqual(["F2"]);
    expect(calls("code-review", "P1")).toHaveLength(5);
    expect(
      loadReport(s.repo, s.key).phases[0].unresolved.map((f) => f.id),
    ).toEqual([]);
  });

  it("has a repair's decline of a blocking finding decided before the next review: declining it settles it", async () => {
    const { agent, calls } = scripted({
      // The reviewer never lets go of F1, whatever the repair says.
      review: (key, round) =>
        key === "P1"
          ? [round === 0 ? high() : { ...high(), rebuttal: "Still wrong" }]
          : [],
      declines: () => [{ finding: "F1", reason: "a.txt is as the plan says" }],
    });
    const s = await setup(agent);
    const asked: string[][] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push([title, ...ids]);
      // The ruling comes before any review of the repair's result.
      expect(calls("code-review", "P1")).toHaveLength(1);
      return ids.find((id) => id === "agree");
    });
    s.judge.why = "a.txt is as the plan says";
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toContain(
      "round 1: the repair declined a blocking finding",
    );
    expect(asked[0][0]).toContain("F1 (high) at a.txt:1");
    expect(asked[0][0]).toContain("Its reason: a.txt is as the plan says");
    expect(asked[0].slice(1)).toEqual(["fix", "agree", "aside"]);
    // Settled: the re-raised finding gates nothing and reaches no repair.
    expect(calls("repair", "P1")).toHaveLength(1);
    expect(calls("repair", "P1")[0].prompt).toContain(
      "declining one disputes it",
    );
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(2);
    expect(reviews[1].prompt).toContain("## Settled findings");
    expect(reviews[1].prompt).not.toContain("## Declined by the repair stage");
    expect(
      loadDecisions(s.repo, s.key).find(
        (d) => d.source === "P1 round 1 (decline)",
      ),
    ).toMatchObject({
      state: "decided",
      decision: expect.stringMatching(/^Decline F1 \(/),
    });
    const entry = loadReport(s.repo, s.key).phases[0];
    expect(entry.declines).toEqual([
      { finding: "F1", reason: "a.txt is as the plan says" },
    ]);
    expect(entry.unresolved).toEqual([]);
  });

  it("sends a rejected dispute back to a repair with the user's reason, and no repair declines it again", async () => {
    const { agent, calls } = scripted({
      // F1 is still there after the fix; it is gone in the third review.
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
      repair: (_key, round) => `repair ${round}\n`,
      // The first repair disputes F1; the one after the fix declines it again.
      declines: (_key, round) =>
        round === 1 ? [] : [{ finding: "F1", reason: "It is right" }],
    });
    const s = await setup(agent);
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids.find((id) => id === "fix") ?? ids[0];
    });
    s.judge.why = "The requirement names another line";
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    // One ruling on the dispute: the later decline of what the user sent
    // back counts for nothing. F1 back after its fix is a stall, continued.
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain("the repair declined a blocking finding");
    expect(asked[1]).toContain("round 1: the review rounds stalled");
    const repairs = calls("repair", "P1");
    expect(repairs).toHaveLength(3);
    // The fix follows the ruling at once, before the next review.
    expect(
      contextOf(repairs[1]).review.findings.map((f: Finding) => f.id),
    ).toEqual(["F1"]);
    expect(repairs[0].prompt).not.toContain("## Sent back to be fixed");
    for (const repair of repairs.slice(1)) {
      expect(repair.prompt).toContain("## Sent back to be fixed");
      expect(repair.prompt).toContain("F1: The requirement names another line");
    }
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(3);
    // No review is handed the repair's decline of it to weigh.
    for (const review of reviews.slice(1)) {
      expect(contextOf(review).declines).toEqual([]);
      expect(review.prompt).not.toContain("## Declined by the repair stage");
      expect(review.prompt).not.toContain("## Settled findings");
    }
    expect(
      loadDecisions(s.repo, s.key).find(
        (d) => d.source === "P1 round 1 (decline)",
      ),
    ).toMatchObject({
      state: "decided",
      decision: expect.stringMatching(/^Fix F1 \(/),
      why: "The requirement names another line",
    });
    expect(loadReport(s.repo, s.key).phases[0].declines).toEqual([]);
  });

  it("lets a repair's decline of a medium finding stand, unasked: the next review is told never to raise it again", async () => {
    const medium = { ...high("F2"), severity: "medium" as const };
    const { agent, calls } = scripted({
      review: (key, round) =>
        key === "P1" && round === 0 ? [high(), medium] : [],
      repair: (_key, round) => `repair ${round}\n`,
      declines: () => [{ finding: "F2", reason: "Not worth it" }],
    });
    const s = await setup(agent);
    s.judge.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.judge.choose).not.toHaveBeenCalled();
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(2);
    expect(contextOf(reviews[1]).declines).toEqual([
      { finding: "F2", reason: "Not worth it" },
    ]);
    expect(reviews[1].prompt).toContain("## Declined by the repair stage");
    expect(reviews[1].prompt).toContain(
      "Its declines stand: never raise one of them again",
    );
    expect(reviews[1].prompt).not.toContain("Re-raise a declined finding");
    expect(loadReport(s.repo, s.key).phases[0].declines).toEqual([
      { finding: "F2", reason: "Not worth it" },
    ]);
  });

  it("records a minor pass's decline, which no review follows", async () => {
    const medium = { ...high("F2"), severity: "medium" as const };
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round === 0 ? [medium] : []),
      declines: () => [{ finding: "F2", reason: "Not worth it" }],
    });
    const s = await setup(agent);
    s.judge.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.judge.choose).not.toHaveBeenCalled();
    expect(calls("code-review", "P1")).toHaveLength(1);
    expect(loadReport(s.repo, s.key).phases[0].declines).toEqual([
      { finding: "F2", reason: "Not worth it" },
    ]);
  });

  it("resumes past a ruled dispute from the journal: the ruling replays and the review is asked as it was", async () => {
    let loop: ActiveLoop | undefined;
    let seen = 0;
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round === 0 ? [high()] : []),
      declines: () => [{ finding: "F1", reason: "It is right" }],
      // The session ends in the review that follows the ruling.
      hook: (request) => {
        if (request.stage === "code-review" && ++seen === 2) {
          loop?.stop("now");
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent);
    let rulings = 0;
    s.judge.choose = answer((_title, ids) => {
      rulings++;
      return ids.find((id) => id === "agree");
    });
    s.judge.why = "The plan says so";
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    expect(s.state("P1")?.state).toBe("active");
    const resumed = await run(s, { until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    expect(rulings).toBe(1);
    expect(calls("repair", "P1")).toHaveLength(1);
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(3);
    expect(contextOf(reviews[2])).toEqual(contextOf(reviews[1]));
    expect(contextOf(reviews[2]).declines).toEqual([
      { finding: "F1", reason: "The plan says so" },
    ]);
  });

  it("resumes with the user's declines settled, from the journal alone", async () => {
    let loop: ActiveLoop | undefined;
    let seen = 0;
    const { agent, calls } = scripted({
      review: (key, round) =>
        key === "P1"
          ? [
              { ...high(), rebuttal: "It is still wrong" },
              ...(round < 2 ? [high("F2")] : []),
            ]
          : [],
      // The session ends in the review that follows the decline of F1 and the
      // repair of F2.
      hook: (request) => {
        if (request.stage === "code-review" && ++seen === 3) {
          loop?.stop("now");
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent);
    let rulings = 0;
    s.judge.choose = answer((_title, ids) => {
      rulings++;
      return ids.find((id) => id === "decline");
    });
    s.judge.finding = "F1";
    s.judge.why = "a.txt holds its id on purpose";
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    expect(s.state("P1")?.state).toBe("active");
    const resumed = await run(s, { until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    // The ruling replays; the review asked again is told what it settled.
    expect(rulings).toBe(1);
    expect(calls("repair", "P1")).toHaveLength(2);
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(4);
    expect(contextOf(reviews[3])).toEqual(contextOf(reviews[2]));
    expect(reviews[3].prompt).toContain(
      "F1 (high) at a.txt:1: Wrong content Declined: a.txt holds its id on purpose",
    );
  });

  it("commits anyway on the user's ruling, and the deliverable becomes unverified naming the phase", async () => {
    const { agent } = scripted({
      review: (key) => (key === "P1" ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "commit"));
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    const p1 = s.state("P1");
    expect(p1?.state).toBe("done");
    expect(git(s.worktree, "show", `${p1?.commit}:a.txt`)).toBe("P1");
    const report = loadReport(s.repo, s.key);
    expect(report.deliverable).toEqual({
      state: "unverified",
      phase: "P1",
      commit: p1?.commit,
      why: "committed anyway at round 1, with what was open then",
    });
    expect(report.phases[0].unresolved.map((f) => f.id)).toEqual(["F1"]);
    // Whoever reads no more than the last message knows all of it.
    const [made] = loadDecisions(s.repo, s.key).filter((d) => d.own);
    expect(made.own).toMatchObject({ about: "finding", commit: p1?.commit });
    expect(lastWords(s)).toEqual([
      "Finished, not verified: 1 finding left open · Two files",
      expect.stringMatching(/^feature\/two-files at \w{12} · built P1 and P2$/),
      "Left open when a phase was committed:",
      "  P1, a.txt:1: Wrong content (the final inspection did not say whether it is gone)",
      "Decided for you: 1",
      `  ${made.id} · P1: ${made.decision} · ${s.judge.why}`,
      expect.stringContaining(`such as "${made.id}: …"`),
      "/obj start runs the final acceptance again",
    ]);
    // Final acceptance passes, but says nothing of what the phase passed over.
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed. The deliverable stays unverified: what a phase was committed with is not shown to be gone",
    );
    expect(
      loadDecisions(s.repo, s.key).find(
        (d) => d.source === "P1 round 1 (stall)",
      )?.decision,
    ).toMatch(
      /^Commit anyway with F1 \(.+\) open; the deliverable is unverified$/,
    );
  });

  it("verifies what was committed anyway once a final inspection finds it gone, and at no other word", async () => {
    let gone: boolean | undefined;
    const script: Script = {
      review: (key) => (key === "P1" ? [high()] : []),
    };
    script.found = () =>
      gone === undefined ? [] : [{ id: "P1-1", gone, evidence: "it reads P1" }];
    const { agent, calls } = scripted(script);
    const s = await setup(agent);
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "commit"));
    await run(s);
    // As an Orca left it whose inspector was not asked: the next start does.
    const state = () => loadReport(s.repo, s.key).deliverable;
    const lines = async () =>
      (await objectiveDigest(exec, s.repo, s.key)).digest;
    expect(await lines()).toContain(
      "Deliverable: not verified: 1 finding left open\n  Left open when a phase was committed: P1, a.txt:1: Wrong content (the final",
    );
    gone = false;
    const { outcome } = await run(s);
    expect(outcome).toMatchObject({ done: [], level: "warning" });
    expect(contextOf(calls("verify")[1]).open).toEqual([
      { id: "P1-1", about: "P1", what: "a.txt:1: Wrong content" },
    ]);
    expect(state().state).toBe("unverified");
    expect(loadReport(s.repo, s.key).final?.left).toEqual([
      "P1, a.txt:1: Wrong content (still there: it reads P1)",
    ]);
    expect(s.plan()?.phases).toHaveLength(2);
    gone = true;
    expect((await run(s)).outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(state()).toMatchObject({
      state: "verified",
      restored: { phase: "P1" },
    });
    expect(lastWords(s)[0]).toBe("Finished · Two files");
    await expect(run(s)).rejects.toThrow("nothing to run");
    expect(calls("verify")).toHaveLength(3);
  });

  /**
   * A repair that changes no file, answers with `summary` and leaves the message
   * as it is, or gives `message`.
   */
  const idleRepair =
    (summary: string, message?: string) => (request: StageScriptRequest) =>
      request.stage === "repair"
        ? {
            message: message ?? `feat: ${contextOf(request).item.title}`,
            summary,
            status: "done",
            questions: [],
            declines: [],
            readings: [],
          }
        : undefined;
  const AT_BASE =
    "Nothing to repair.\nRed at base: lint — exits 1 on every tree, this one's parent included";

  it("rechecks a baseline when a later phase adds a new failure under the same id", async () => {
    const { agent, calls } = scripted({ hook: idleRepair(AT_BASE) });
    const s = await setup(agent, {
      lint: "echo old; if test -f b.txt; then echo new; fi; exit 1",
    });
    s.judge.choose = answer(
      (_title, ids) =>
        ids.find((id) => id === "baseline") ?? ids.find((id) => id === "aside"),
    );
    s.judge.why = "The existing failure";
    await run(s);
    expect(loadRecords(s.repo, s.key).baseline).toHaveLength(1);
    expect(calls("repair", "P2")).toHaveLength(1);
    expect(s.state("P2")?.state).toBe("blocked");
  });

  it("keeps a baseline whose output differs between runs only by noise", async () => {
    const { agent, calls } = scripted({ hook: idleRepair(AT_BASE) });
    const s = await setup(agent, {
      lint: 'echo old; echo "time $RANDOM$RANDOM$RANDOM"; exit 1',
    });
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids.find((id) => id === "baseline");
    });
    s.judge.why = "The existing failure";
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    expect(asked).toHaveLength(1);
    expect(calls("repair", "P2")).toHaveLength(0);
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "verified",
    });
  });

  it("accepts a baseline's check that fails otherwise in the first final run and as accepted in the second", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orca-odd-"));
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const odd = path.join(directory, "odd");
    const { agent, calls } = scripted({ hook: idleRepair(AT_BASE) });
    // Red as at the base, but for the one run that finds the file.
    const s = await setup(agent, {
      lint: `echo old; if test -e '${odd}'; then rm '${odd}'; echo other; fi; exit 1`,
    });
    s.judge.choose = answer((_title, ids) =>
      ids.find((id) => id === "baseline"),
    );
    s.judge.why = "The existing failure";
    expect((await run(s)).outcome.done).toEqual(["P1", "P2"]);
    const tips = [git(s.worktree, "rev-parse", "HEAD")];
    // Another tip, and so another acceptance, whose first run of it differs.
    commitFile(s.worktree, "more.txt", "more\n");
    tips.push(git(s.worktree, "rev-parse", "HEAD"));
    fs.writeFileSync(odd, "");
    const { outcome } = await run(s);
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(fs.existsSync(odd)).toBe(false);
    // Each acceptance by its commit: a directory lists them in no order.
    const final = path.join(loopDir(s.repo, s.key), "final");
    expect(fs.readdirSync(final)).toHaveLength(2);
    expect(
      tips.map((tip) =>
        events(path.join(final, `${tip.slice(0, 12)}-1`)).flatMap((e) =>
          e.type === "final-again" ? [e.data] : [],
        ),
      ),
    ).toEqual([[{ ids: [] }], [{ ids: ["lint"] }]]);
    // The second run is the one that is compared with the base, and judged.
    const context = contextOf(calls("verify").at(-1) as StageScriptRequest);
    expect(context.accepted).toMatchObject([{ check: "lint" }]);
    expect(
      (context.checks as { id: string; detail: string }[]).find(
        (c) => c.id === "lint",
      )?.detail,
    ).not.toContain("other");
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
  });

  it.each([
    ["addBaseline", objectiveStore.addBaseline],
    ["saveDecision", objectiveStore.saveDecision],
  ] as const)(
    "completes a ruling that was cut off at %s, with each of its records once",
    async (at, write) => {
      const { agent } = scripted({
        hook: idleRepair(
          `${AT_BASE}\nRed at base: types — exits 1 on every tree too`,
        ),
      });
      const s = await setup(agent, { lint: "false", types: "exit 1" });
      const real = write as (...args: unknown[]) => unknown;
      const spy = vi.spyOn(objectiveStore, at) as unknown as ReturnType<
        typeof vi.fn
      >;
      const choose = vi.fn(
        answer((_title, ids) => {
          // Written, and then the process is gone.
          spy.mockImplementationOnce((...args) => {
            real(...args);
            throw new Error("gone");
          });
          return ids.find((id) => id === "baseline");
        }),
      );
      s.judge.choose = choose;
      s.judge.why = "Both were red before";
      const { outcome } = await run(s, { until: "P1" });
      spy.mockRestore();
      expect(outcome.reason).toContain("gone");
      expect(journal(s, "ruling")).toEqual([]);
      expect(loadRecords(s.repo, s.key).baseline).toHaveLength(
        at === "addBaseline" ? 1 : 2,
      );

      expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
      expect(choose).toHaveBeenCalledTimes(1);
      const [{ id }] = journal(s, "decision-made").map(
        (e) => e.data as { id: string },
      );
      expect(loadRecords(s.repo, s.key).baseline).toMatchObject([
        { id: "B1", check: "lint", answer: id },
        { id: "B2", check: "types", answer: id },
      ]);
      expect(
        loadDecisions(s.repo, s.key).filter((d) =>
          d.source.startsWith("P1 round 1"),
        ),
      ).toHaveLength(1);
      expect(journal(s, "ruling").map((e) => e.data)).toEqual([
        expect.objectContaining({
          ruling: "accept",
          accepted: [
            expect.objectContaining({ check: "lint", entry: "B1" }),
            expect.objectContaining({ check: "types", entry: "B2" }),
          ],
        }),
      ]);
    },
  );

  it("accepts a check the repair found red at the base for the whole objective: no later phase asks, and the deliverable stays verified", async () => {
    const { agent, calls } = scripted({ hook: idleRepair(AT_BASE) });
    const s = await setup(agent, { lint: "false" });
    const asked: string[][] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push([title, ...ids]);
      return ids.find((id) => id === "baseline");
    });
    s.judge.why = "lint was red before this objective";
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    // One ruling, in P1, once its repair left the check failing again.
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toMatch(
      /^P1 Create a · round 1: a check fails again\n/,
    );
    expect(asked[0].slice(1)).toEqual(["baseline", "carry", "aside"]);
    const source = "P1 round 1 (check)";
    expect(loadRecords(s.repo, s.key).baseline).toEqual([
      {
        answer: expect.any(String),
        id: "B1",
        check: "lint",
        description: "exits 1 on every tree, this one's parent included",
        reason: "lint was red before this objective",
        source,
      },
    ]);
    expect(
      loadDecisions(s.repo, s.key).find((d) => d.source === source),
    ).toMatchObject({
      state: "decided",
      decision:
        "Accept check lint as known red at the base (B1): exits 1 on every tree, this one's parent included",
      why: "lint was red before this objective",
    });
    // P1 committed the tree its one review read; P2 never repaired or asked.
    expect(calls("repair", "P1")).toHaveLength(1);
    expect(calls("code-review", "P1")).toHaveLength(1);
    expect(calls("repair", "P2")).toHaveLength(0);
    const review = calls("code-review", "P2")[0];
    expect(review.prompt).toContain("### lint (`bash -c false`): FAILED");
    expect(review.prompt).toContain(
      "## Accepted red checks\n\nThese failures were accepted: they do not gate this change",
    );
    expect(review.prompt).toContain(
      "- lint: known red at the objective's base (B1): exits 1 on every tree, this one's parent included",
    );
    // The journaled context carries no baseline: only the prompt does.
    expect(contextOf(review)).not.toHaveProperty("accepted");
    const report = loadReport(s.repo, s.key);
    expect(report.deliverable).toEqual({ state: "verified" });
    expect(report.phases.map((p) => p.checks.at(-1))).toEqual([
      { id: "lint", passed: false, known: "B1" },
      { id: "lint", passed: false, known: "B1" },
    ]);
    expect(
      fs.readFileSync(
        path.join(s.repo.storage, "objectives", s.key, "report.md"),
        "utf8",
      ),
    ).toContain("lint ✕ (known red at base: B1)");
    // Final acceptance passes over it, and tells the verifier why.
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(contextOf(calls("verify")[0]).accepted).toEqual([
      {
        check: "lint",
        why: "known red at the objective's base (B1): exits 1 on every tree, this one's parent included",
      },
    ]);
  });

  const low = { ...high("F3"), severity: "low" as const };
  /** The findings and flags of P1's rounds, as journaled. */
  const rounds = (s: Setup) =>
    journal(s, "review").map((e) => {
      const { findings, unreviewed, reused } = e.data as {
        findings: Finding[];
        unreviewed?: boolean;
        reused?: boolean;
      };
      return [
        findings.map((f) => f.id).join(),
        unreviewed ? "unreviewed" : reused ? "reused" : "reviewed",
      ];
    });

  it("reviews an unchanged tree once, and after a repair that changed nothing offers no other, across resumes", async () => {
    let loop: ActiveLoop | undefined;
    let repairs = 0;
    const { agent, calls } = scripted({
      review: () => [low],
      hook: (request) => {
        // The session ends in the first repair, and in the one after the ruling.
        if (request.stage === "repair" && [1, 3].includes(++repairs)) {
          loop?.stop("now");
          throw new Error("killed");
        }
        return idleRepair("Could not fix it")(request);
      },
    });
    const s = await setup(agent, { lint: "false" });
    const start = async () => {
      loop = await s.executor.start(s.ctx, s.repo, s.key, { until: "P1" });
      return loop;
    };
    await (await start()).done;
    expect(rounds(s)).toEqual([["F3", "reviewed"]]);

    // Stopped again while the ruling waits: the resume asks the same.
    const waits = vi.fn(async (_title: string, _ids: string[]) => undefined);
    s.judge.choose = waits;
    const waiting = await start();
    await vi.waitFor(() => expect(waits).toHaveBeenCalledOnce());
    waiting.stop("now");
    await waiting.done;
    const asked: Array<[string, string[]]> = [];
    s.judge.choose = answer((title, ids) => {
      asked.push([title, ids]);
      return ids.find((id) => id === "carry");
    });
    s.judge.why = "red upstream";
    await (await start()).done;
    expect(s.state("P1")?.state).toBe("active");
    expect((await (await start()).done).done).toEqual(["P1"]);

    expect(asked).toHaveLength(1);
    expect(asked[0]).toEqual(waits.mock.calls[0].slice(0, 2));
    expect(asked[0][0]).toContain(
      "The last repair changed no file and the same checks are still red, so another repair round is not offered.",
    );
    expect(asked[0][1]).toEqual(["carry", "aside"]);
    expect(calls("code-review", "P1")).toHaveLength(1);
    // The low finding was taken over, and got its minor pass.
    expect(rounds(s)).toEqual([
      ["F3", "reviewed"],
      ["F3", "reused"],
      ["", "unreviewed"],
    ]);
    const entry = loadReport(s.repo, s.key).phases[0];
    expect(entry).toMatchObject({ rounds: 1, repairs: 2 });
    expect(entry.unresolved.map((f) => f.id)).toEqual(["F3"]);
  });

  const unruled: Finding = {
    ...high("M1"),
    location: "commit message",
    rationale: "AGENTS.md asks for a Refs footer, and there is none",
    evidence: "AGENTS.md, Commits",
  };
  const RULED = "feat: Create a\n\nRefs: #7";

  it("hands the reviewer the commit message, and has one that breaks a rule put right without a change of a file", async () => {
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round === 0 ? [unruled] : []),
      hook: idleRepair("Added the footer", RULED),
    });
    const s = await setup(agent);
    s.judge.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.judge.choose).not.toHaveBeenCalled();
    expect(rounds(s)).toEqual([
      ["M1", "reviewed"],
      ["", "reviewed"],
    ]);
    const [first, second] = calls("code-review", "P1");
    expect(first.prompt).toContain("```text\nfeat: Create a\n```");
    expect(first.prompt).not.toContain("with another message");
    expect(second.prompt).toContain(`\`\`\`text\n${RULED}\n\`\`\``);
    expect(second.prompt).toContain("with another message");
    // In the prompt alone: a review that an older Orca began still replays.
    expect(contextOf(first)).not.toHaveProperty("message");
    const [repair] = calls("repair", "P1");
    expect(repair.prompt).toContain("```text\nfeat: Create a\n```");
    expect(contextOf(repair)).not.toHaveProperty("message");
    expect(
      git(s.worktree, "log", "-1", "--format=%B", s.state("P1")?.commit ?? ""),
    ).toBe(RULED);
    expect(loadReport(s.repo, s.key).deliverable.state).toBe("verified");
  });

  it("shows a repair that asked something the commit message it had given by then", async () => {
    let turns = 0;
    const { agent, calls } = scripted({
      review: (_key, round) => (round === 0 ? [unruled] : []),
      hook: (request) => {
        const answer = idleRepair("Added the footer", RULED)(request);
        return answer && turns++ === 0
          ? { ...answer, status: "needs_input", questions: ["Which issue?"] }
          : answer;
      },
    });
    const s = await setup(agent);
    s.judge.choose = async () => "#7";
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    const [asked, answered] = calls("repair", "P1");
    expect(asked.prompt).toContain("```text\nfeat: Create a\n```");
    expect(answered.prompt).toContain(`\`\`\`text\n${RULED}\n\`\`\``);
  });

  it("asks what to do when a commit message is given back as it was", async () => {
    const { agent, calls } = scripted({
      review: () => [unruled],
      hook: idleRepair("It is fine"),
    });
    const s = await setup(agent);
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids.find((id) => id === "aside");
    });
    await run(s, { until: "P1" });
    expect(asked).toEqual([
      expect.stringContaining(
        "P1 Create a · round 1: the review rounds stalled",
      ),
    ]);
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(2);
    expect(reviews[1].prompt).toContain("```text\nfeat: Create a\n```");
    expect(reviews[1].prompt).not.toContain("with another message");
  });

  it("reviews the message given in place of one that a commit hook refused, and commits it", async () => {
    const { agent, calls } = scripted({
      hook: idleRepair("Added the footer", RULED),
    });
    const s = await setup(agent);
    installHook(
      s,
      "commit-msg",
      'grep -q "^Refs:" "$1" || { echo "no Refs"; exit 1; }',
    );
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(refusals(s)).toEqual([
      expect.objectContaining({ site: "round-0", kind: "hook" }),
    ]);
    expect(rounds(s)).toEqual([
      ["", "reviewed"],
      ["", "reviewed"],
    ]);
    expect(calls("code-review", "P1")[1].prompt).toContain(RULED);
    expect(git(s.worktree, "log", "-1", "--format=%B")).toBe(RULED);
  });

  it("runs the checks again over an unchanged tree, and commits it on its review once they pass", async () => {
    const { agent, calls } = scripted({ hook: idleRepair("Lint is flaky") });
    const flaky = fs.mkdtempSync(path.join(os.tmpdir(), "orca-flaky-"));
    cleanups.push(() => fs.rmSync(flaky, { recursive: true }));
    const s = await setup(agent, {
      lint: `test -f '${flaky}/ran' || { touch '${flaky}/ran'; false; }`,
    });
    s.judge.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.judge.choose).not.toHaveBeenCalled();
    expect(calls("code-review", "P1")).toHaveLength(1);
    expect(rounds(s)).toEqual([
      ["", "reviewed"],
      ["", "reused"],
    ]);
  });

  it("offers a repair for a check that is newly red over an unchanged tree", async () => {
    const { agent, calls } = scripted({ hook: idleRepair("Nothing to do") });
    const seen = fs.mkdtempSync(path.join(os.tmpdir(), "orca-seen-"));
    cleanups.push(() => fs.rmSync(seen, { recursive: true }));
    const s = await setup(agent, {
      lint: "false",
      types: `test ! -f '${seen}/ran' && touch '${seen}/ran'`,
    });
    const asked: string[][] = [];
    s.judge.choose = answer((_title, ids) => {
      asked.push(ids);
      return ids[0];
    });
    s.judge.why = "red upstream";
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(asked.map((ids) => ids[0])).toEqual(["repair", "carry"]);
    expect(calls("repair", "P1")).toHaveLength(2);
    expect(calls("code-review", "P1")).toHaveLength(1);
  });

  it.each([
    ["claims", "Nothing to repair", AT_BASE, true],
    ["retracts", AT_BASE, "Lint is mine after all", false],
  ])(
    "compares with the base what the turn after a rejected dispute %s",
    async (_what, first, second, offered) => {
      let repairs = 0;
      const { agent } = scripted({
        review: () => [high()],
        hook: (request) => {
          if (request.stage !== "repair") return undefined;
          const dispute = ++repairs === 1;
          return {
            ...idleRepair(dispute ? first : second)(request),
            declines: dispute ? [{ finding: "F1", reason: "It is right" }] : [],
          };
        },
      });
      const s = await setup(agent, { lint: "false" });
      const asked: string[][] = [];
      s.judge.choose = answer((_title, ids) => {
        asked.push(ids);
        return ids.find((id) => id === "fix") ?? "aside";
      });
      await run(s, { until: "P1" });
      expect(repairs).toBe(2);
      expect(asked).toHaveLength(2);
      expect(asked[1].includes("baseline")).toBe(offered);
    },
  );

  it("reviews an unchanged tree again when the repair declined a finding", async () => {
    const { agent, calls } = scripted({
      review: (_key, round) => (round === 0 ? [low] : []),
      declines: () => [{ finding: "F3", reason: "It is meant so" }],
    });
    const s = await setup(agent, { lint: "false" });
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "carry"));
    s.judge.why = "red upstream";
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(rounds(s)).toEqual([
      ["F3", "reviewed"],
      ["", "reviewed"],
    ]);
    expect(contextOf(calls("code-review", "P1")[1]).declines).toEqual([
      { finding: "F3", reason: "It is meant so" },
    ]);
  });

  it("reviews an unchanged tree again when the repair was answered, also after a stop", async () => {
    let loop: ActiveLoop | undefined;
    let repairs = 0;
    let reviews = 0;
    const { agent, calls } = scripted({
      hook: (request) => {
        // The session ends in the review that follows the answer.
        if (request.stage === "code-review" && ++reviews === 2) {
          loop?.stop("now");
          throw new Error("killed");
        }
        const idle = idleRepair("Left it")(request);
        return idle && ++repairs === 1
          ? { ...idle, status: "needs_input", questions: ["Keep the id?"] }
          : idle;
      },
    });
    const s = await setup(agent, { lint: "false" });
    s.judge.choose = answer((_title, ids) =>
      ids.length ? ids.find((id) => id === "carry") : "Yes, keep it",
    );
    loop = await s.executor.start(s.ctx, s.repo, s.key, { until: "P1" });
    await loop.done;
    expect(rounds(s)).toEqual([["", "reviewed"]]);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(rounds(s)).toEqual([
      ["", "reviewed"],
      ["", "reviewed"],
    ]);
    expect(calls("code-review", "P1").at(-1)?.prompt).toContain("Yes, keep it");
  });

  it.each([
    ["the phase before accepted", "P2"],
    ["the ruling before the repair accepted", "P1"],
  ])(
    "repairs a check that %s once it fails in another way, before it offers no repair",
    async (_when, id) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-other-"));
      cleanups.push(() => fs.rmSync(dir, { recursive: true }));
      let repairs = 0;
      const { agent, calls } = scripted({
        // The finding, not lint, is what the repair before the change is for.
        review: (key, round) =>
          key === id && round < (id === "P1" ? 2 : 1) ? [high()] : [],
        hook: (request, context) => {
          if (
            request.stage === "repair" &&
            itemOf(context) === id &&
            ++repairs === (id === "P1" ? 2 : 1)
          )
            fs.writeFileSync(path.join(dir, "other"), "");
          return idleRepair(AT_BASE)(request);
        },
      });
      // Never the base's failure: that has neither file.
      const file = id === "P1" ? "a.txt" : "b.txt";
      const s = await setup(agent, {
        lint: `echo old; if test -f ${file} && test -f '${dir}/other'; then echo new; fi; exit 1`,
      });
      const asked: string[][] = [];
      s.judge.choose = answer((title, ids) => {
        asked.push([title.split("\n")[0], ...ids]);
        return asked.length === 1 ? "baseline" : "aside";
      });
      s.judge.why = "red before the objective";
      await run(s);
      expect(s.state(id)?.state).toBe("blocked");
      expect(asked).toHaveLength(2);
      const round = id === "P1" ? 3 : 2;
      expect(asked[1][0]).toContain(`round ${round}: a check fails again`);
      expect(asked[1].slice(1)).toEqual(["carry", "aside"]);
      expect(calls("repair", id)).toHaveLength(round);
      expect(
        events(latestAttempt(s.repo, s.key, id) ?? "")
          .filter((e) => e.type === "review")
          .map((e) => (e.data as { gating?: string[] }).gating),
      ).toEqual(
        id === "P1"
          ? [["lint"], ["lint"], ["lint"], ["lint"]]
          : [undefined, ["lint"], ["lint"]],
      );
    },
  );

  it("resumes an interrupted minor pass that followed a baseline check's other failure and its ruling", async () => {
    let loop: ActiveLoop | undefined;
    let repairs = 0;
    const { agent, calls } = scripted({
      review: (key) => (key === "P2" ? [low] : []),
      hook: (request, context) => {
        if (request.stage !== "repair" || itemOf(context) !== "P2")
          return idleRepair(AT_BASE)(request);
        // The session ends in the minor pass, which writes on the resume.
        if (++repairs === 2) {
          loop?.stop("now");
          throw new Error("killed");
        }
        if (repairs === 3)
          fs.writeFileSync(
            path.join(String(request.options.cwd), "b.txt"),
            "polished\n",
          );
        return idleRepair("Could not fix it")(request);
      },
    });
    // P1 accepts the base's failure; P2 has another, so it gates there.
    const s = await setup(agent, {
      lint: "echo old; if test -f b.txt; then echo new; fi; exit 1",
    });
    const choose = vi.fn(
      answer((title) => (title.startsWith("P1") ? "baseline" : "carry")),
    );
    s.judge.choose = choose;
    s.judge.why = "red before the objective";
    loop = await s.executor.start(s.ctx, s.repo, s.key, { until: "P2" });
    await loop.done;
    expect(s.state("P2")?.state).toBe("active");
    const { outcome } = await run(s, { until: "P2" });
    expect(outcome.done).toEqual(["P2"]);
    expect(choose).toHaveBeenCalledTimes(2);
    expect(calls("repair", "P2")).toHaveLength(3);
    expect(git(s.worktree, "show", `${s.state("P2")?.commit}:b.txt`)).toBe(
      "polished",
    );
    // What was accepted for P2 alone is not the baseline's failure.
    const report = loadReport(s.repo, s.key);
    expect(report.phases.map((p) => p.checks.at(-1))).toEqual([
      { id: "lint", passed: false, known: "B1" },
      { id: "lint", passed: false, accepted: true },
    ]);
    expect(report.deliverable).toMatchObject({
      state: "unverified",
      phase: "P2",
    });
  });

  it("repairs a red check that only a refused commit's repair came after, before it offers no repair", async () => {
    const { agent, calls } = scripted({
      review: (_key, round) => (round < 2 ? [high()] : []),
      hook: idleRepair("Could not fix it"),
    });
    const s = await setup(agent, { lint: "false" });
    preCommit(s, "exit 1");
    const asked: string[][] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push([title.split("\n")[0], ...ids]);
      return asked.length === 1 ? "commit" : "aside";
    });
    await run(s, { until: "P1" });
    // The hook's repair was handed the hook's output alone.
    expect(calls("repair", "P1").map((r) => contextOf(r).checks[0].id)).toEqual(
      ["A1", "commit-hook", "A1"],
    );
    expect(asked).toHaveLength(2);
    expect(asked[1][0]).toContain("round 3: a check fails again");
    expect(asked[1].some((id) => id === "repair")).toBe(false);
  });

  it("offers the baseline only when the repair says the check is red at the base; carrying on is per phase and restored by a passing final acceptance", async () => {
    const { agent, calls } = scripted({ hook: idleRepair("Could not fix it") });
    const s = await setup(agent, { lint: "test -f b.txt" });
    const asked: string[][] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push([title, ...ids]);
      return ids.find((id) => id === "carry");
    });
    s.judge.why = "lint is broken upstream";
    const first = await run(s, { until: "P1" });
    expect(first.outcome.done).toEqual(["P1"]);
    expect(asked).toHaveLength(1);
    expect(asked[0].join("\n")).not.toContain("known red at the base");
    expect(asked[0].join("\n")).not.toContain("Commit anyway");
    expect(loadRecords(s.repo, s.key).baseline).toEqual([]);
    const p1 = s.state("P1");
    const carried = {
      state: "unverified",
      phase: "P1",
      commit: p1?.commit,
      why: "committed with check lint red, accepted for the phase",
      restorable: true,
    };
    expect(loadReport(s.repo, s.key).deliverable).toEqual(carried);
    expect(loadReport(s.repo, s.key).phases[0].checks.at(-1)).toEqual({
      id: "lint",
      passed: false,
      accepted: true,
    });
    expect(
      loadDecisions(s.repo, s.key).find(
        (d) => d.source === "P1 round 1 (check)",
      ),
    ).toMatchObject({
      decision: "Carry on with check lint red, this phase only",
      why: "lint is broken upstream",
    });
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P2"]);
    expect(asked).toHaveLength(1);
    expect(calls("repair", "P2")).toHaveLength(0);
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    const { restorable: _restorable, state: _state, ...was } = carried;
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "verified",
      restored: {
        ...was,
        by: git(s.worktree, "rev-parse", "HEAD"),
      },
    });
  });

  it("keeps a commit anyway that a passing final acceptance says nothing of", async () => {
    const { agent } = scripted({
      hook: idleRepair("Could not fix it"),
      review: (key) => (key === "P2" ? [high()] : []),
    });
    const s = await setup(agent, { lint: "test -f b.txt" });
    s.judge.choose = answer((title) =>
      title.startsWith("P1") ? "carry" : "commit",
    );
    s.judge.why = "lint is broken upstream";
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    expect(outcome.reason).toMatch(
      /^Every phase is done and final acceptance passed\. The deliverable stays unverified/,
    );
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "unverified",
      phase: "P2",
      commit: s.state("P2")?.commit,
      why: "committed anyway at round 1, with what was open then",
    });
  });

  it("resumes past an accepted baseline from the journal: the ruling replays and the entry is written once", async () => {
    let loop: ActiveLoop | undefined;
    const { agent, calls } = scripted({
      hook: (request) => {
        // The session ends in P2's review, after P1's ruling and commit.
        if (
          request.stage === "code-review" &&
          contextOf(request)?.item?.id === "P2"
        ) {
          if (loop) {
            loop.stop("now");
            loop = undefined;
            throw new Error("killed");
          }
          return undefined;
        }
        return idleRepair(AT_BASE)(request);
      },
    });
    const s = await setup(agent, { lint: "false" });
    let rulings = 0;
    s.judge.choose = answer((_title, ids) => {
      rulings++;
      return ids.find((id) => id === "baseline");
    });
    s.judge.why = "red before the objective";
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    expect(s.state("P1")?.state).toBe("done");
    expect(s.state("P2")?.state).toBe("active");
    const resumed = await run(s);
    expect(resumed.outcome.done).toEqual(["P2"]);
    expect(rulings).toBe(1);
    expect(loadRecords(s.repo, s.key).baseline.map((b) => b.id)).toEqual([
      "B1",
    ]);
    expect(calls("repair")).toHaveLength(1);
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "verified",
    });
  });

  it("resumes a phase stopped after its baseline ruling: the round judges as it did, and the repair is told what was accepted", async () => {
    let loop: ActiveLoop | undefined;
    let repairs = 0;
    const { agent, calls } = scripted({
      // A finding blocks beside the check, so a repair follows the ruling.
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
      hook: (request) => {
        if (request.stage !== "repair") return undefined;
        // The session ends in the repair that follows the ruling.
        if (++repairs === 2) {
          loop?.stop("now");
          throw new Error("killed");
        }
        return idleRepair(AT_BASE)(request);
      },
    });
    const s = await setup(agent, { lint: "false" });
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids.find((id) => id === "baseline");
    });
    s.judge.why = "red before the objective";
    loop = await s.executor.start(s.ctx, s.repo, s.key, { until: "P1" });
    await loop.done;
    expect(s.state("P1")?.state).toBe("active");
    expect(loadRecords(s.repo, s.key).baseline).toHaveLength(1);
    const resumed = await run(s, { until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    // The stop is the one first ruled on, though the baseline now holds
    // its check: the ruling replays instead of being asked again.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/round 1: the review rounds stalled/);
    expect(loadRecords(s.repo, s.key).baseline).toHaveLength(1);
    const repair = calls("repair", "P1").at(-1);
    expect(repair?.prompt).not.toContain("## Failed checks");
    expect(repair?.prompt).toContain(
      "## Accepted red checks\n\nThese failures were accepted. They are not yours to fix",
    );
    expect(calls("repair", "P1")[0].prompt).toContain(
      "say so in your summary on a line of its own: `Red at base: <check id> —",
    );
    // What it is told to compare with is what the controller compares with.
    const { commit } = frozenBase(s, "P1") as { commit: string };
    expect(calls("repair", "P1")[0].prompt).toContain(
      `at its base ${commit} too`,
    );
    expect(calls("repair", "P1")[0].prompt).toContain(`git show ${commit}:`);
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "verified",
    });
  });

  /** Installs `script` as the repository's hook `name`. */
  const installHook = (s: Setup, name: string, script: string) => {
    const hooks = path.join(
      git(
        s.worktree,
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ),
      "hooks",
    );
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    });
  };
  const preCommit = (s: Setup, script: string) =>
    installHook(s, "pre-commit", script);
  const refusals = (s: Setup) =>
    events(latestAttempt(s.repo, s.key, "P1") ?? "")
      .filter((e) => e.type === "commit-refused")
      .map((e) => e.data as { attempt: number; site: string; kind: string });
  const REFUSING =
    'if grep -q bad a.txt 2>/dev/null; then echo "lint: a.txt holds bad"; exit 1; fi';

  it("sends a failing commit hook back to repair with its output, then reviews again before committing", async () => {
    const { agent, calls } = scripted({
      repair: () => "good\n",
      hook: (request) => {
        if (request.stage !== "implement") return undefined;
        fs.writeFileSync(
          path.join(request.options.cwd as string, "a.txt"),
          "bad\n",
        );
        return {
          message: "feat: Create a",
          summary: "Wrote it",
          status: "done",
          questions: [],
          declines: [],
          readings: [],
        };
      },
    });
    const s = await setup(agent);
    preCommit(s, REFUSING);
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids[0];
    });
    const base = git(s.worktree, "rev-parse", "HEAD");
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(asked).toEqual([]);
    expect(refusals(s)).toEqual([
      expect.objectContaining({ attempt: 0, site: "round-0", kind: "hook" }),
    ]);
    // The hook's output reached one repair as a failed check, and a fresh
    // review judged the repaired tree before the second commit.
    const repairs = calls("repair", "P1");
    expect(repairs).toHaveLength(1);
    expect(contextOf(repairs[0]).checks).toEqual([
      {
        id: "commit-hook",
        ok: false,
        detail: expect.stringContaining("lint: a.txt holds bad"),
      },
    ]);
    expect(repairs[0].prompt).toContain("lint: a.txt holds bad");
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(2);
    expect(contextOf(reviews[1]).diff).toContain("+good");
    const commit = s.state("P1")?.commit ?? "";
    expect(git(s.worktree, "rev-parse", `${commit}^`)).toBe(base);
    expect(git(s.worktree, "show", `${commit}:a.txt`)).toBe("good");
    expect(loadReport(s.repo, s.key).phases[0]).toMatchObject({
      rounds: 2,
      repairs: 1,
    });
    expect(loadReport(s.repo, s.key).deliverable.state).toBe("verified");
  });

  it("keeps no mark of a commit anyway that a hook refused, once an ordinary one follows", async () => {
    const { agent, calls } = scripted({
      review: (_key, round) => (round < 2 ? [high()] : []),
      repair: (_key, round) => (round === 0 ? "bad\n" : "good\n"),
    });
    const s = await setup(agent);
    preCommit(s, REFUSING);
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "commit"));
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(journal(s, "ruling").map((e) => e.data)).toEqual([
      expect.objectContaining({ ruling: "commit", round: 1 }),
    ]);
    expect(refusals(s)).toEqual([
      expect.objectContaining({ site: "round-1", kind: "hook" }),
    ]);
    expect(loadReport(s.repo, s.key).deliverable.state).toBe("verified");
    // Nor is what was refused said to stand, or to be in the commit that followed.
    const [made] = loadDecisions(s.repo, s.key).filter((d) => d.own);
    expect(made.decision).toMatch(/^Commit anyway/);
    expect(made.own).toMatchObject({ refused: true });
    expect(made.own?.commit).toBeUndefined();
    expect(lastWords(s)).toContainEqual(
      expect.stringContaining(
        `${made.id} · P1 · nothing came of it, as the commit was refused: Commit`,
      ),
    );
    // And the final acceptance is not told to go by it.
    await run(s);
    const others = loadDecisions(s.repo, s.key).filter((d) => d.own?.commit);
    const direction = JSON.stringify(calls("verify")[0]);
    // As a word of its own: a temporary directory's random name may hold "D2".
    const names = (id: string) => new RegExp(`(?<![\\w-])${id}(?![\\w-])`);
    expect(direction).toMatch(names(others[0].id));
    expect(direction).not.toMatch(names(made.id));
  });

  it("undoes a commit whose hook rewrote the tree and reviews the rewritten tree before committing it", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    preCommit(
      s,
      "[ -f a.txt ] || exit 0\nprintf 'formatted\\n' > a.txt\ngit add a.txt",
    );
    const base = git(s.worktree, "rev-parse", "HEAD");
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(refusals(s)).toEqual([
      expect.objectContaining({ attempt: 0, site: "round-0", kind: "changed" }),
    ]);
    // No repair: the hook's output is checked and reviewed as it stands, and
    // the hook leaves that tree alone on the next commit.
    expect(calls("repair", "P1")).toHaveLength(0);
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(2);
    expect(contextOf(reviews[0]).diff).toContain("+P1");
    expect(contextOf(reviews[1]).diff).toContain("+formatted");
    const commit = s.state("P1")?.commit ?? "";
    expect(git(s.worktree, "rev-parse", "HEAD")).toBe(commit);
    expect(git(s.worktree, "rev-parse", `${commit}^`)).toBe(base);
    expect(git(s.worktree, "show", `${commit}:a.txt`)).toBe("formatted");
    expect(git(s.worktree, "status", "--porcelain")).toBe("");
  });

  it("reviews again what a hook refused after a minor pass", async () => {
    const medium = { ...high("F2"), severity: "medium" as const };
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round === 0 ? [medium] : []),
      // The minor pass writes what the hook refuses; the hook's repair mends it.
      repair: (_key, round) => (round === 0 ? "bad\n" : "P1\n"),
    });
    const s = await setup(agent);
    preCommit(s, REFUSING);
    s.judge.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.judge.choose).not.toHaveBeenCalled();
    expect(refusals(s)).toEqual([
      expect.objectContaining({ attempt: 0, site: "round-1", kind: "hook" }),
    ]);
    // No review followed the minor pass; one judged the hook's repair.
    expect(calls("repair", "P1")).toHaveLength(2);
    expect(calls("code-review", "P1")).toHaveLength(2);
    expect(
      journal(s, "review").map(
        (e) => (e.data as { unreviewed?: boolean }).unreviewed,
      ),
    ).toEqual([undefined, true, undefined]);
  });

  it("reviews what a minor pass left when the hook's repair changes nothing about it", async () => {
    const { agent, calls } = scripted({
      review: (_key, round) => (round === 0 ? [low] : []),
      repair: () => "bad\n",
    });
    const s = await setup(agent);
    preCommit(s, REFUSING);
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "aside"));
    await run(s, { until: "P1" });
    // No reviewer had seen the tree the hook refused.
    expect(rounds(s)).toEqual([
      ["F3", "reviewed"],
      ["", "unreviewed"],
      ["", "reviewed"],
    ]);
    expect(contextOf(calls("code-review", "P1")[1]).diff).toContain("+bad");
  });

  it("has a second refused commit decided, and offers none over the hook", async () => {
    const { agent, calls } = scripted({ repair: () => "bad again\n" });
    const s = await setup(agent);
    preCommit(s, 'echo "hook says no"; exit 1');
    const asked: string[][] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push([title, ...ids]);
      return ids.find((id) => id === "aside");
    });
    const base = git(s.worktree, "rev-parse", "HEAD");
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toMatch(
      /^P1 Create a · round 1: the commit was refused\n/,
    );
    expect(asked[0][0]).toContain("hook says no");
    expect(asked[0].slice(1)).toEqual(["repair", "aside"]);
    expect(refusals(s).map((r) => [r.attempt, r.site, r.kind])).toEqual([
      [0, "round-0", "hook"],
      [1, "round-1", "hook"],
    ]);
    expect(calls("repair", "P1")).toHaveLength(1);
    expect(calls("code-review", "P1")).toHaveLength(2);
    expect(s.state("P1")?.state).toBe("blocked");
    expect(
      loadDecisions(s.repo, s.key).find((d) => d.state === "open")?.source,
    ).toBe("P1 round 1 (commit)");
    expect(git(s.worktree, "rev-parse", "HEAD")).toBe(base);
  });

  it("resumes a phase stopped while repairing a refused commit, without asking for the same commit twice", async () => {
    let loop: ActiveLoop | undefined;
    let stopped = false;
    const { agent, calls } = scripted({
      repair: () => "good\n",
      hook: (request) => {
        const cwd = request.options.cwd as string;
        if (request.stage === "implement") {
          fs.writeFileSync(path.join(cwd, "a.txt"), "bad\n");
          return {
            message: "feat: Create a",
            summary: "Wrote it",
            status: "done",
            questions: [],
            declines: [],
            readings: [],
          };
        }
        if (request.stage === "repair" && !stopped) {
          stopped = true;
          loop?.stop("now");
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent);
    preCommit(s, REFUSING);
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    expect(s.state("P1")?.state).toBe("active");
    expect(refusals(s)).toHaveLength(1);
    const resumed = await run(s, { until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    // The first review and the refusal replay from the journal; only the
    // repair and the review of its result run.
    expect(refusals(s)).toHaveLength(1);
    expect(calls("implement", "P1")).toHaveLength(1);
    expect(calls("code-review", "P1")).toHaveLength(2);
    expect(git(s.worktree, "show", `${s.state("P1")?.commit}:a.txt`)).toBe(
      "good",
    );
  });

  /** Commits a.txt as P1 would write it: the phase's work is already there. */
  const alreadyDone = (s: Setup) => {
    fs.writeFileSync(path.join(s.worktree, "a.txt"), "P1\n");
    git(s.worktree, "add", "a.txt");
    git(s.worktree, "commit", "-m", "feat: a, ahead of its phase");
    return git(s.worktree, "rev-parse", "HEAD");
  };
  const propertiesOf = (request: StageScriptRequest) =>
    (request.schema as unknown as { properties: Record<string, unknown> })
      .properties;
  const itemOf = (context: Record<string, unknown>) =>
    (context.item as { id: string }).id;
  const journal = (s: Setup, type: string) =>
    events(latestAttempt(s.repo, s.key, "P1") ?? "").filter(
      (e) => e.type === type,
    );

  it("never passes or commits a phase that changed nothing: the controller raises the finding, and the user continues or blocks", async () => {
    // The implementer and the repair both write what the base already holds.
    const { agent, calls } = scripted();
    const s = await setup(agent);
    const base = alreadyDone(s);
    const asked: string[][] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push([title, ...ids]);
      return ids.find((id) => id === "aside");
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual([]);
    // Green checks and no reviewer: the finding is the controller's own.
    expect(calls("code-review", "P1")).toHaveLength(0);
    const repairs = calls("repair", "P1");
    expect(repairs).toHaveLength(1);
    expect(contextOf(repairs[0]).review.findings).toEqual([
      expect.objectContaining({ id: "empty-change", severity: "critical" }),
    ]);
    expect(repairs[0].prompt).toContain("produced no reviewable change");
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toMatch(
      /^P1 Create a · round 1: the phase changed nothing\n/,
    );
    expect(asked[0].slice(1)).toEqual(["repair", "aside"]);
    expect(s.state("P1")?.state).toBe("blocked");
    expect(s.state("P1")?.commit).toBeUndefined();
    expect(
      loadDecisions(s.repo, s.key).find((d) => d.state === "open")?.source,
    ).toBe("P1 round 1 (empty)");
    expect(journal(s, "review-accepted")).toHaveLength(0);
    expect(git(s.worktree, "rev-parse", "HEAD")).toBe(base);
    const entry = loadReport(s.repo, s.key).phases[0];
    expect(entry).toMatchObject({ rounds: 0, repairs: 1 });
    expect(entry.unresolved.map((f) => f.id)).toEqual(["empty-change"]);
  });

  it("repairs an empty phase as it is told to, whatever finding of that name was declined before", async () => {
    const { agent, calls } = scripted({
      // The first review names a finding of its own as the controller's.
      review: (_key, round) =>
        round === 0
          ? [high("empty-change"), { ...high("F2"), severity: "medium" }]
          : [],
      repair: (_key, round) => ["one\n", "P1\n", "P1\n", "two\n"][round],
    });
    const s = await setup(agent);
    alreadyDone(s);
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids.find((id) => id === "decline") ?? "repair";
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(asked).toEqual([
      expect.stringContaining("round 1: the review rounds stalled"),
      expect.stringContaining("round 2: the phase changed nothing"),
      expect.stringContaining("round 3: the phase changed nothing"),
    ]);
    expect(calls("repair", "P1")).toHaveLength(4);
    expect(journal(s, "commit-refused")).toEqual([]);
  });

  it("reports a repair's decline of the empty change at the empty stop, not as a dispute", async () => {
    const { agent } = scripted({
      declines: () => [
        { finding: "empty-change", reason: "An earlier phase wrote it" },
      ],
    });
    const s = await setup(agent);
    alreadyDone(s);
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids.find((id) => id === "aside");
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("round 1: the phase changed nothing");
    expect(asked[0]).toContain("The repair says: An earlier phase wrote it");
  });

  it("reviews and commits a phase once a repair gives it a change", async () => {
    const { agent, calls } = scripted({ repair: () => "P1 again\n" });
    const s = await setup(agent);
    const base = alreadyDone(s);
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return ids[0];
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(asked).toEqual([]);
    // Only the tree that holds a change reaches a reviewer.
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(1);
    expect(contextOf(reviews[0]).diff).toContain("+P1 again");
    expect(
      contextOf(reviews[0]).previous.findings.map((f: Finding) => f.id),
    ).toEqual(["empty-change"]);
    const commit = s.state("P1")?.commit ?? "";
    expect(git(s.worktree, "rev-parse", `${commit}^`)).toBe(base);
    expect(git(s.worktree, "rev-parse", `${commit}^{tree}`)).not.toBe(
      git(s.worktree, "rev-parse", `${base}^{tree}`),
    );
    // The round without a change had no reviewer.
    expect(loadReport(s.repo, s.key).phases[0]).toMatchObject({
      rounds: 1,
      repairs: 1,
    });
  });

  it("sets a phase aside on an open decision, builds what does not wait for it, and says what does", async () => {
    const { agent, calls } = scripted({
      review: (key) => (key === "P1" ? [high()] : []),
    });
    const s = await setup(agent, { plan: false });
    installPlan(
      ...([s.repo, s.key] as const),
      saveProposal(
        ...([s.repo, s.key] as const),
        draft([
          phase(1, { design: ["G7"] }),
          phase(2),
          phase(3, { dependencies: ["P1"] }),
          phase(4, { dependencies: ["P3"] }),
        ]),
      ).number,
    );
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "aside"));
    const { outcome } = await run(s);
    const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
    expect(open).toMatchObject({ source: "P1 round 1 (stall)" });
    expect(open?.question).toMatch(
      /^P1 is blocked: The review still found: F1 \(a\.txt:1: Wrong content\)\. How should it go on\? /,
    );
    expect(s.state("P1")).toMatchObject({
      state: "blocked",
      blockedOn: open?.id,
    });
    // Its work is on a ref that the decision names, and P2 began without it.
    const ref = `refs/orca/${s.key}/P1`;
    expect(open?.question).toContain(`Its work is on ${ref}: git show ${ref}`);
    expect(git(s.worktree, "show", `${ref}:a.txt`)).toBe("P1");
    expect(git(s.worktree, "rev-parse", `${ref}^`)).toBe(
      git(s.worktree, "rev-parse", "main"),
    );
    expect(outcome.done).toEqual(["P2"]);
    expect(git(s.worktree, "ls-tree", "--name-only", "HEAD")).not.toContain(
      "a.txt",
    );
    expect(git(s.worktree, "status", "--porcelain")).toBe("");
    // The view shows that work, not the worktree.
    expect((await phaseDetails(exec, s.repo, s.key, "P1")).join("\n")).toMatch(
      /\+P1/,
    );
    // What waits for it is not built, and nothing is final.
    for (const id of ["P3", "P4"]) {
      expect(s.state(id)?.state).toBe("pending");
      expect(calls("implement", id)).toHaveLength(0);
    }
    expect(calls("verify")).toHaveLength(0);
    const waits = `P1 is blocked on ${open?.id}, and P3, P4 wait for it: ${open?.question}\nDecide ${open?.id} in the discussion, then /obj start goes on with P1`;
    expect(outcome).toMatchObject({
      reason: `Nothing is left that can be built now. ${waits}`,
      level: "warning",
    });
    expect(
      journalEvents(s.repo, s.key).findLast(
        (e) => e.type === "executor-stopped",
      )?.data,
    ).toMatchObject({ cause: "blocked" });
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("blocked");
    expect(loadReport(s.repo, s.key).phases[0]).toMatchObject({
      id: "P1",
      rounds: 2,
    });
    expect(loadReport(s.repo, s.key).phases[0].commit).toBeUndefined();
    // It is Orca's own to have set it aside, and says where the work is.
    expect(open?.own).toMatchObject({ about: "aside", ref });
    expect(lastWords(s)[0]).toBe("Stopped: P1 set aside · Two files");
    expect(lastWords(s)[1]).toMatch(/ · built P2 · still to build: P3, P4$/);
    expect(lastWords(s).join("\n")).toContain(waits);
    expect(lastWords(s)).toContain(
      `  ${open?.id} · P1: Set aside · ${s.judge.why}`,
    );
    expect(await refusal(s)).toBe(waits);
    expect(await refusal(s, { until: "P4" })).toBe(waits);
  });

  it("can be told to stop earlier than at a phase that waits for a blocked one", async () => {
    const { agent } = scripted({
      review: (key) => (key === "P1" ? [high()] : []),
    });
    const s = await setup(agent, { plan: false });
    const plan = draft([
      phase(1),
      phase(2),
      phase(3),
      phase(4),
      phase(5, { dependencies: ["P1"] }),
    ]);
    installPlan(s.repo, s.key, saveProposal(s.repo, s.key, plan).number);
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "aside"));
    await run(s, { until: "P1" });
    const loop = await s.executor.start(s.ctx, s.repo, s.key, { until: "P5" });
    expect(loop.phases).toEqual(["P2", "P3", "P4"]);
    expect(() => loop.stop("after", "P5")).toThrow("stops after P4 at the");
    loop.stop("after", "P3");
    expect((await loop.done).done).toEqual(["P2", "P3"]);
  });

  it.each([
    ["this build's generation", undefined],
    // Set aside before an update: the work on the ref is still the user's.
    ["generation 7", 7],
  ])(
    "restarts a settled block at implement with the work that was set aside and the decision, in an attempt of %s",
    async (_of, generation) => {
      const found: (string | undefined)[] = [];
      const { agent, calls } = scripted({
        review: (_key, n) => (n < 2 ? [high()] : []),
        hook: (request) => {
          if (request.stage === "implement") found.push(inTree(s, "a.txt"));
          return undefined;
        },
      });
      const s: Setup = await setup(agent);
      s.judge.choose = answer((_title, ids) =>
        ids.find((id) => id === "aside"),
      );
      await run(s, { until: "P1" });
      const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
      if (!open) throw new Error("missing block");
      expect(fs.existsSync(path.join(s.worktree, "a.txt"))).toBe(false);
      if (generation) {
        const file = path.join(
          loopDir(s.repo, s.key),
          "P1",
          "1",
          "contract.json",
        );
        fs.writeFileSync(
          file,
          JSON.stringify({
            ...JSON.parse(fs.readFileSync(file, "utf8")),
            generation,
          }),
        );
      }
      saveDecision(s.repo, s.key, {
        ...open,
        state: "decided",
        decision: "Keep the uppercase token",
      });
      const resumed = await run(s, { until: "P1" });
      expect(resumed.outcome.done).toEqual(["P1"]);
      expect(calls("implement", "P1")).toHaveLength(2);
      expect(found).toEqual([undefined, "P1\n"]);
      expect(calls("implement", "P1")[1].prompt).toContain(
        `kept on refs/orca/${s.key}/P1, is back in the worktree`,
      );
      expect(calls("implement", "P1")[1].prompt).toContain(
        "Keep the uppercase token",
      );
      expect(s.state("P1")?.state).toBe("done");
      // The work came back, and went into the commit with what led to it.
      const placed = loadDecisions(s.repo, s.key).find((d) => d.id === open.id);
      expect(placed?.own?.commit).toBe(s.state("P1")?.commit);
      expect(placed?.own?.ref).toBeUndefined();
    },
  );

  /** `P1` set aside after its second review, as whoever decides says. */
  const aside = answer((_title, ids) => ids.find((id) => id === "aside"));
  const settle = (s: Setup, decision = "Go") => {
    for (const d of loadDecisions(s.repo, s.key))
      if (d.state === "open")
        saveDecision(s.repo, s.key, { ...d, state: "decided", decision });
  };
  const saved = (s: Setup) =>
    git(s.worktree, "for-each-ref", "--format=%(refname)", `refs/orca/${s.key}`)
      .split("\n")
      .filter(Boolean);
  const inTree = (s: Setup, file: string) => {
    const at = path.join(s.worktree, file);
    return fs.existsSync(at) ? fs.readFileSync(at, "utf8") : undefined;
  };
  /** `git` fails, from the `skip`-th on once, where its command line has `part`. */
  const cutGit = (s: Setup, part: string, skip = 0) => {
    const { exec: whole } = s.pi;
    let left = skip;
    s.pi.exec = async (command, args, options) => {
      if (args.join(" ").includes(part) && left-- === 0) {
        s.pi.exec = whole;
        throw new Error("gone");
      }
      return whole(command, args, options);
    };
  };

  it.each<[string, (s: Setup) => void]>([
    ["before anything was kept", (s) => cutGit(s, "commit-tree")],
    ["before the ref was made", (s) => cutGit(s, "update-ref refs/orca")],
    [
      "before the kept work was looked at again",
      (s) => cutGit(s, "rev-parse --verify --quiet refs/orca", 1),
    ],
    [
      "before the attempt had word of it",
      () => {
        const save = objectiveStore.saveDecision;
        const saving = vi.spyOn(objectiveStore, "saveDecision");
        saving.mockImplementation((...args) => {
          const made = save(...args);
          if (args[2].question?.includes("Its work is on")) {
            saving.mockRestore();
            throw new Error("gone");
          }
          return made;
        });
      },
    ],
    ["before the worktree went back", (s) => cutGit(s, "--aggressive")],
    ["amid the way back", (s) => cutGit(s, "update-index -q --refresh")],
    [
      "once the worktree was back",
      (s) => cutGit(s, "diff --name-only --no-ext"),
    ],
    [
      "before its report",
      () => {
        vi.spyOn(objectiveStore, "saveReport").mockImplementationOnce(() => {
          throw new Error("gone");
        });
      },
    ],
    [
      "before the phase was blocked",
      () => {
        const update = objectiveStore.updatePhase;
        const updating = vi.spyOn(objectiveStore, "updatePhase");
        updating.mockImplementation((...args) => {
          if (args[3].state !== "blocked") return update(...args);
          updating.mockRestore();
          throw new Error("gone");
        });
      },
    ],
  ])("sets a phase aside whole when it was cut off %s", async (_when, cut) => {
    const { agent, calls } = scripted({
      review: (_key, n) => (n < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = aside;
    try {
      cut(s);
      const { outcome } = await run(s, { until: "P1" });
      expect(outcome).toMatchObject({
        reason: expect.stringContaining("gone"),
        level: "error",
      });
      expect(s.state("P1")?.state).toBe("active");
      // It is in the worktree, or on the ref, or both.
      expect(
        inTree(s, "a.txt") ??
          `${git(s.worktree, "show", `refs/orca/${s.key}/P1:a.txt`)}\n`,
      ).toBe("P1\n");
    } finally {
      vi.restoreAllMocks();
    }
    const { outcome } = await run(s, { until: "P1", resume: true });
    const { blockedOn } = s.state("P1") ?? {};
    expect(outcome.reason).toContain(`P1 is blocked on ${blockedOn}`);
    expect(saved(s)).toEqual([`refs/orca/${s.key}/P1`]);
    expect(git(s.worktree, "show", `refs/orca/${s.key}/P1:a.txt`)).toBe("P1");
    const [open, ...more] = loadDecisions(s.repo, s.key).filter(
      (d) => d.state === "open",
    );
    expect(more).toEqual([]);
    expect(open.question.split("Its work is on")).toHaveLength(2);
    expect(git(s.worktree, "status", "--porcelain", "--ignored")).toBe("");
    expect(loadReport(s.repo, s.key).phases.map((p) => p.id)).toEqual(["P1"]);
    // Nothing of it ran again.
    expect(calls("implement", "P1")).toHaveLength(1);
    expect(calls("code-review", "P1")).toHaveLength(2);
  });

  it.each([
    ["before anything was put back", "--aggressive"],
    ["amid the way", "update-index -q --refresh"],
    ["once it was back", "ls-files --others --exclude-standard"],
  ])(
    "goes on with the work that was set aside when it was cut off %s",
    async (_when, part) => {
      const found: (string | undefined)[] = [];
      const { agent, calls } = scripted({
        review: (_key, n) => (n < 2 ? [high()] : []),
        hook: (request) => {
          if (request.stage === "implement") found.push(inTree(s, "a.txt"));
          return undefined;
        },
      });
      const s: Setup = await setup(agent);
      s.judge.choose = aside;
      await run(s, { until: "P1" });
      settle(s);
      cutGit(s, part);
      const cut = await run(s, { until: "P1" });
      expect(cut.outcome.reason).toContain("gone");
      expect(s.state("P1")?.state).toBe("active");
      const { outcome } = await run(s, { until: "P1", resume: true });
      expect(outcome.done).toEqual(["P1"]);
      expect(found).toEqual([undefined, "P1\n"]);
      expect(calls("implement", "P1")).toHaveLength(2);
    },
  );

  it("leaves the worktree as it is and ends the build when the work cannot be put away whole", async () => {
    const { agent, calls } = scripted({
      review: (_key, n) => (n < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = aside;
    cutGit(s, "--aggressive");
    await run(s);
    // Someone goes on with the file before the build is started again.
    fs.writeFileSync(path.join(s.worktree, "a.txt"), "by hand\n");
    const { outcome } = await run(s, { resume: true });
    expect(outcome.level).toBe("error");
    expect(outcome.reason).toMatch(
      /^P1 is to be set aside, but the worktree cannot be put back \(its work is on refs\/orca\/.*\/P1\): Changed since by something else: a\.txt\. .* is left as it is/,
    );
    expect(inTree(s, "a.txt")).toBe("by hand\n");
    expect(s.state("P1")?.state).toBe("active");
    expect(calls("implement", "P2")).toHaveLength(0);
  });

  it("goes on with every phase whose decision is settled, and keeps the work of each block", async () => {
    let stubborn = 4;
    const { agent, calls } = scripted({
      review: () => (stubborn-- > 0 ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = aside;
    const first = await run(s);
    expect(first.outcome.done).toEqual([]);
    expect(first.outcome.reason).toMatch(
      /P1 is blocked on D2: [^\n]*\nP2 is blocked on D3: [^\n]*\nDecide D2, D3 /,
    );
    // A phase of its own is built beside them.
    const adHoc = notesPhase();
    expect((await run(s, { adHoc })).outcome.done).toEqual(["P3"]);
    settle(s);
    stubborn = 2;
    // P1 is set aside once more; P2 is built on what P3 left.
    const second = await run(s);
    expect(second.outcome.done).toEqual(["P2"]);
    expect(s.state("P1")).toMatchObject({ state: "blocked", blockedOn: "D4" });
    expect(saved(s).sort()).toEqual([
      `refs/orca/${s.key}/P1`,
      `refs/orca/${s.key}/P1-2`,
      `refs/orca/${s.key}/P2`,
    ]);
    settle(s);
    const third = await run(s);
    expect(third.outcome.done).toEqual(["P1"]);
    expect(third.outcome.reason).toContain("final acceptance passed");
    expect(calls("implement", "P1")).toHaveLength(3);
    expect(calls("implement", "P1")[2].prompt).toContain(
      `kept on refs/orca/${s.key}/P1-2, is back in the worktree`,
    );
  });

  it("tells the implementer where the work is, and starts clean, where the plan or the branch has it otherwise by now", async () => {
    const found: (string | undefined)[] = [];
    const { agent, calls } = scripted({
      review: (_key, n) => (n < 2 || n === 3 ? [high()] : []),
      hook: (request) => {
        if (request.stage === "implement") found.push(inTree(s, "a.txt"));
        return undefined;
      },
    });
    const s: Setup = await setup(agent);
    s.judge.choose = aside;
    await run(s, { until: "P1" });
    settle(s);
    // The branch has a file of that name now.
    commitFile(s.worktree, "a.txt", "the user's\n");
    expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
    expect(found).toEqual([undefined, "the user's\n"]);
    const said = `kept on refs/orca/${s.key}/P1, and was not put back`;
    expect(calls("implement", "P1")[1].prompt).toContain(said);
    expect(calls("implement", "P1")[1].prompt).toContain(
      `git show refs/orca/${s.key}/P1`,
    );
    // What was left behind is on its ref still, and in no commit.
    const [left] = loadDecisions(s.repo, s.key).filter((d) => d.own);
    expect(left.own?.ref).toBe(`refs/orca/${s.key}/P1`);
    expect(left.own?.commit).toBeUndefined();

    // Planned anew, it is not begun with work for another plan.
    const other: Setup = await setup(agent);
    other.judge.choose = aside;
    const asked = calls("implement").length;
    const { outcome } = await run(other, { until: "P2" });
    expect(outcome.done).toEqual(["P1"]);
    expect(other.state("P2")?.state).toBe("blocked");
    settle(other);
    const [one, two] = other.plan()?.phases ?? [];
    const { blockedOn: _, ...rest } = two;
    installPlan(
      ...([other.repo, other.key] as const),
      saveProposal(
        ...([other.repo, other.key] as const),
        draft([one, { ...rest, state: "pending", goal: "Another b.txt" }]),
      ).number,
    );
    expect((await run(other, { until: "P2" })).outcome.done).toEqual(["P2"]);
    expect(calls("implement").slice(asked).at(-1)?.prompt).toContain(
      `kept on refs/orca/${other.key}/P2, and was not put back`,
    );
  });

  it("finds the work again after a crash that left its next attempt unbegun", async () => {
    const found: (string | undefined)[] = [];
    const { agent, calls } = scripted({
      review: (_key, n) => (n < 2 ? [high()] : []),
      hook: (request) => {
        if (request.stage === "implement") found.push(inTree(s, "a.txt"));
        return undefined;
      },
    });
    const s: Setup = await setup(agent);
    s.judge.choose = aside;
    await run(s, { until: "P1" });
    settle(s);
    const update = objectiveStore.updatePhase;
    const updating = vi.spyOn(objectiveStore, "updatePhase");
    updating.mockImplementation((...args) => {
      if (args[3].state === "active") throw new Error("gone");
      return update(...args);
    });
    try {
      expect((await run(s, { until: "P1" })).outcome.reason).toContain("gone");
    } finally {
      updating.mockRestore();
    }
    expect(s.state("P1")?.state).toBe("pending");
    expect(latestAttempt(s.repo, s.key, "P1")).toMatch(/P1\/2$/);
    expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
    expect(found).toEqual([undefined, "P1\n"]);
    expect(calls("implement", "P1")[1].prompt).toContain(
      "is back in the worktree",
    );
  });

  it("begins no retry without the work over edits that came before its first step", async () => {
    const { agent, calls } = scripted({
      review: (_key, n) => (n < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = aside;
    await run(s, { until: "P1" });
    settle(s);
    commitFile(s.worktree, "a.txt", "the user's\n");
    const stray = path.join(s.worktree, "stray.txt");
    fs.writeFileSync(stray, "stray\n");
    const refused = async () =>
      (await run(s, { until: "P1", resume: true })).outcome.reason;
    expect(await refused()).toContain("not P1's (stray.txt)");
    expect(s.state("P1")?.state).toBe("active");
    fs.rmSync(stray);
    const readme = path.join(s.worktree, "README.md");
    const before = fs.readFileSync(readme, "utf8");
    fs.writeFileSync(readme, "by hand\n");
    expect(await refused()).toContain("not P1's (README.md)");
    // Staged alone, too.
    git(s.worktree, "add", "README.md");
    fs.writeFileSync(readme, before);
    expect(await refused()).toContain("not P1's (README.md)");
    expect(calls("implement", "P1")).toHaveLength(1);
    git(s.worktree, "reset", "-q");
    expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
  });

  it.each([
    ["and then with the retry", false],
    ["though the retry needs a new plan by then", true],
  ])(
    "goes on with a phase in progress before one whose decision is settled, %s",
    async (_what, changes) => {
      let loop: ActiveLoop | undefined;
      const { agent, calls } = scripted({
        review: (key, n) => (key === "P1" && n < 2 ? [high()] : []),
        hook: (request, context) => {
          if (
            request.stage !== "code-review" ||
            itemOf(context) !== "P3" ||
            calls("code-review", "P3").length > 1
          )
            return undefined;
          loop?.stop("now");
          throw new Error("killed");
        },
      });
      const s = await setup(agent);
      s.judge.choose = aside;
      await run(s, { until: "P1" });
      loop = await s.executor.start(s.ctx, s.repo, s.key, {
        adHoc: {
          ...{ title: "Add notes", goal: "notes.txt exists", design: [] },
          acceptance: [{ id: "N1", command: "true", args: [], timeout: 10000 }],
        },
      });
      await loop.done;
      expect(s.state("P3")?.state).toBe("active");
      settle(s);
      if (changes)
        updateObjective(s.repo, s.key, {
          constraints: [{ id: "C1", text: "Write nothing else" }],
        });
      const { outcome } = await run(s, { resume: true });
      if (!changes) {
        expect(outcome.done).toEqual(["P3", "P1", "P2"]);
        return;
      }
      expect(outcome.done).toEqual(["P3", "P2"]);
      expect(outcome.reason).toContain(
        "P1 did not go on: The blocked phase's contract changed",
      );
      expect(s.state("P1")?.state).toBe("blocked");
      await expect(run(s)).rejects.toBeInstanceOf(NeedsPlan);
    },
  );

  it("counts the phase in progress first, for a stop after another and for where the build ends", async () => {
    let loop: ActiveLoop | undefined;
    let stop: () => void = () => {};
    let bad = ["P1"];
    const { agent, calls } = scripted({
      review: (key) => (bad.includes(key) ? [high()] : []),
      hook: (request, context) => {
        if (request.stage === "code-review" && itemOf(context) === "P2") stop();
        return undefined;
      },
    });
    /** P1's decision is settled, and P2 is in progress. */
    const begun = async () => {
      const s = await setup(agent, { plan: false });
      installPlan(
        ...([s.repo, s.key] as const),
        saveProposal(
          ...([s.repo, s.key] as const),
          draft([phase(1), phase(2), phase(3)]),
        ).number,
      );
      s.judge.choose = aside;
      bad = ["P1"];
      stop = () => {
        loop?.stop("now");
        throw new Error("killed");
      };
      loop = await s.executor.start(s.ctx, s.repo, s.key);
      await loop.done;
      stop = () => {};
      expect(s.state("P1")?.state).toBe("blocked");
      expect(s.state("P2")?.state).toBe("active");
      settle(s);
      return s;
    };
    const s = await begun();
    bad = [];
    stop = () => loop?.stop("after", "P1");
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    expect(loop.phases).toEqual(["P2", "P1", "P3"]);
    expect(await loop.done).toMatchObject({
      done: ["P2", "P1"],
      reason: "Stopped after P1 (--until)",
    });

    const other = await begun();
    bad = ["P2"];
    const implemented = calls("implement", "P1").length;
    loop = await other.executor.start(other.ctx, other.repo, other.key, {
      until: "P2",
    });
    expect(loop.phases).toEqual(["P2"]);
    const outcome = await loop.done;
    expect(outcome).toMatchObject({ done: [], level: "warning" });
    expect(outcome.reason).toMatch(
      /^Stopped after P2 \(--until\)\. P1 is blocked on /,
    );
    expect(other.state("P2")?.state).toBe("blocked");
    expect(calls("implement", "P1")).toHaveLength(implemented);
    expect(
      journalEvents(other.repo, other.key).findLast(
        (e) => e.type === "executor-stopped",
      )?.data,
    ).toMatchObject({ cause: "blocked" });
  });

  it("does not take what only the work itself has git ignore for a stranger's", async () => {
    const { agent } = scripted({
      review: (_key, n) => (n < 2 ? [high()] : []),
      hook: (request) => {
        if (request.stage !== "implement") return undefined;
        fs.writeFileSync(path.join(s.worktree, ".gitignore"), "out/\n");
        fs.mkdirSync(path.join(s.worktree, "out"), { recursive: true });
        fs.writeFileSync(path.join(s.worktree, "out/a.bin"), "built\n");
        return undefined;
      },
    });
    const s: Setup = await setup(agent);
    s.judge.choose = aside;
    // The next phase must not commit it, and nobody but the user removes it.
    const { outcome } = await run(s);
    expect(outcome.reason).toContain(
      "uncommitted changes (out/a.bin): commit or discard them before P2 starts. P1, which was set aside, had changed what git ignores: they may be files it left. P1 is blocked",
    );
    expect(s.state("P2")?.state).toBe("pending");
    expect(inTree(s, "out/a.bin")).toBe("built\n");
    settle(s);
    const stray = path.join(s.worktree, "stray.txt");
    fs.writeFileSync(stray, "stray\n");
    const held = await run(s, { until: "P1" });
    expect(held.outcome.reason).toBe(
      "The objective worktree has files that are not P1's (stray.txt): move or discard them before P1 goes on",
    );
    fs.rmSync(stray);
    expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
    expect(
      git(s.worktree, "ls-tree", "-r", "--name-only", "HEAD").split("\n"),
    ).not.toContain("out/a.bin");
  });

  it.each([
    ["refuses", 'if grep -q last a.txt; then echo "no"; exit 1; fi', "hook"],
    [
      "rewrites",
      "grep -q last a.txt || exit 0\necho formatted > a.txt\ngit add a.txt",
      "changed",
    ],
  ])(
    "sets the phase aside when a hook %s the commit after the last review",
    async (_what, script, kind) => {
      const { agent, calls } = scripted({
        // Each a new finding, so that no round stalls for one that is back.
        review: (_key, round) => (round < 4 ? [high(`F${round}`)] : []),
        repair: (_key, round) => (round === 3 ? "last\n" : `try ${round}\n`),
      });
      const s = await setup(agent);
      preCommit(s, script);
      const asked: string[][] = [];
      s.judge.choose = answer((title, ids) => {
        asked.push([title, ...ids]);
        return ids[0];
      });
      const { outcome } = await run(s, { until: "P1" });
      expect(calls("code-review", "P1")).toHaveLength(5);
      expect(refusals(s)).toEqual([
        expect.objectContaining({ attempt: 0, site: "round-4", kind }),
      ]);
      expect(asked.at(-1)?.slice(1)).toEqual(["aside"]);
      expect(s.state("P1")?.state).toBe("blocked");
      expect(outcome.reason).toContain("no review is left for another tree");
      expect(git(s.worktree, "show", `refs/orca/${s.key}/P1:a.txt`)).toBe(
        kind === "hook" ? "last" : "formatted",
      );
      expect(git(s.worktree, "status", "--porcelain")).toBe("");
    },
  );

  it.each([
    ["first", 0],
    ["last", 4],
  ])(
    "takes the %s commit for refused when it was cut off after a hook changed files",
    async (_which, round) => {
      const { agent, calls } = scripted({
        review: (key, n) => (key === "P1" && n < round ? [high(`F${n}`)] : []),
        repair: (_key, n) => `try ${n}\n`,
      });
      const s = await setup(agent);
      s.judge.choose = answer((_title, ids) => ids[0]);
      // Once: it formats, and then runs a suite that never ends.
      const ran = path.join(s.bare.root, "hook-ran");
      preCommit(
        s,
        `[ -f a.txt ] || exit 0\n[ -f '${ran}' ] && exit 0\necho formatted > a.txt\ntouch '${ran}'\nsleep 600`,
      );
      const base = git(s.worktree, "rev-parse", "HEAD");
      const loop = await s.executor.start(s.ctx, s.repo, s.key, {
        until: "P1",
      });
      await vi.waitFor(() => expect(fs.existsSync(ran)).toBe(true));
      loop.stop("now");
      expect((await loop.done).reason).toContain("Stopped now");
      expect(git(s.worktree, "rev-parse", "HEAD")).toBe(base);
      // What the user adds meanwhile is reviewed like the rest.
      fs.writeFileSync(path.join(s.worktree, "b.txt"), "by hand\n");
      const { outcome } = await run(s, { until: "P1", resume: true });
      expect(refusals(s)).toEqual([
        expect.objectContaining({
          ...{ attempt: 0, site: `round-${round}`, kind: "changed" },
          detail: expect.stringContaining("The commit was cut off"),
        }),
      ]);
      const reviews = calls("code-review", "P1");
      expect(reviews).toHaveLength(5 - (round ? 0 : 3));
      const kept = round ? `refs/orca/${s.key}/P1` : "HEAD";
      expect(s.state("P1")?.state).toBe(round ? "blocked" : "done");
      expect(outcome.done).toEqual(round ? [] : ["P1"]);
      expect(git(s.worktree, "show", `${kept}:a.txt`)).toBe("formatted");
      expect(git(s.worktree, "show", `${kept}:b.txt`)).toBe("by hand");
      if (!round) expect(contextOf(reviews[1]).diff).toContain("+by hand");
    },
  );

  it.each([
    ["first", 0],
    ["last", 4],
  ])(
    "is done with a phase whose %s commit a hook left edits beside, which the next gate names",
    async (_which, round) => {
      const { agent, calls } = scripted({
        review: (key, n) => (key === "P1" && n < round ? [high(`F${n}`)] : []),
        repair: (_key, n) => `try ${n}\n`,
      });
      const s = await setup(agent);
      preCommit(s, "[ -f a.txt ] && echo formatted > a.txt; exit 0");
      s.judge.choose = answer((_title, ids) => ids[0]);
      // Cut off right after, it finds the commit again.
      const update = objectiveStore.updatePhase;
      const updating = vi.spyOn(objectiveStore, "updatePhase");
      updating.mockImplementation((...args) => {
        if (args[3].state === "done") throw new Error("gone");
        return update(...args);
      });
      try {
        expect((await run(s)).outcome.reason).toBe("gone");
      } finally {
        updating.mockRestore();
      }
      const { outcome } = await run(s, { resume: true });
      expect(outcome.done).toEqual(["P1"]);
      // The clean review commits even in the last round, with no repeat on recovery.
      expect(calls("code-review", "P1")).toHaveLength(round + 1);
      expect(outcome.reason).toBe(
        "The objective worktree has uncommitted changes (a.txt): commit or discard them before P2 starts",
      );
      expect(git(s.worktree, "show", "HEAD:a.txt")).toBe(
        round ? "try 3" : "P1",
      );
      expect(inTree(s, "a.txt")).toBe("formatted\n");
    },
  );

  it("keeps what a phase left open when it is cut off as the phase is done", async () => {
    const { agent } = scripted({
      review: (_key, round) => (round < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "commit"));
    const update = objectiveStore.updatePhase;
    const updating = vi.spyOn(objectiveStore, "updatePhase");
    updating.mockImplementation((...args) => {
      if (args[3].state === "done") throw new Error("gone");
      return update(...args);
    });
    try {
      expect((await run(s, { until: "P1" })).outcome.reason).toBe("gone");
    } finally {
      updating.mockRestore();
    }
    expect(s.state("P1")?.state).toBe("active");
    const kept = loadReport(s.repo, s.key);
    expect(kept.phases).toHaveLength(1);
    expect(kept.deliverable).toMatchObject({ state: "unverified" });
    const tip = git(s.worktree, "rev-parse", "HEAD");
    expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
    expect(s.state("P1")?.commit).toBe(tip);
    expect(git(s.worktree, "rev-parse", "HEAD")).toBe(tip);
    expect(loadReport(s.repo, s.key)).toEqual(kept);
  });

  it("gives a step its two attempts again after a stop, whatever became of those before", async () => {
    let turn = 0;
    let loop: ActiveLoop | undefined;
    const { agent, calls } = scripted({
      hook: (request) => {
        if (request.stage !== "code-review") return undefined;
        turn++;
        if (turn === 1) {
          loop?.stop("now");
          throw new Error("killed");
        }
        if (turn === 2) throw new Error("no valid answer");
        return undefined;
      },
    });
    const s = await setup(agent);
    const start = async () => {
      loop = await s.executor.start(s.ctx, s.repo, s.key, {
        ...{ until: "P1", resume: true },
      });
      return loop.done;
    };
    expect((await start()).reason).toContain("Stopped now");
    expect((await start()).done).toEqual(["P1"]);
    expect(calls("code-review", "P1")).toHaveLength(3);
  });

  it("adds an ad-hoc phase, validated but not confirmed, and runs it first without the planner", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    const fields = notesPhase();
    await expect(
      s.executor.start(s.ctx, s.repo, s.key, {
        adHoc: { ...fields, requirements: ["R9"] },
      }),
    ).rejects.toThrow(/breaks the rules of a plan[\s\S]*R9/);
    await expect(
      s.executor.start(s.ctx, s.repo, s.key, {
        adHoc: {
          ...fields,
          acceptance: [{ ...fields.acceptance[0], id: "A1" }],
        },
      }),
    ).rejects.toThrow(/breaks the rules of a plan/);
    // It names the design points it realizes, and they must exist.
    await expect(
      s.executor.start(s.ctx, s.repo, s.key, {
        adHoc: { ...fields, design: ["G7", "G9"] },
      }),
    ).rejects.toThrow(
      /breaks the rules of a plan[\s\S]*unknown design point G9/,
    );
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
    // Nor is it added once the point was removed from the spec while the loop
    // checked its models.
    const racing = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight: async () => {
        updateObjective(s.repo, s.key, { design: [] });
      },
    });
    await expect(
      racing.start(s.ctx, s.repo, s.key, {
        adHoc: { ...fields, design: ["G7"] },
      }),
    ).rejects.toThrow(MEANWHILE);
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
    const { loop, outcome } = await run(s, { adHoc: fields, until: "P3" });
    expect(loop.adHoc).toMatchObject({ id: "P3", source: "loop" });
    expect(loop.phases).toEqual(["P3"]);
    expect(outcome.done).toEqual(["P3"]);
    expect(s.plan()?.phases.map((p) => [p.id, p.state])).toEqual([
      ["P3", "done"],
      ["P1", "pending"],
      ["P2", "pending"],
    ]);
    // Asked for alone, as a small change is, it is where the loop stops:
    // the phases planned before it wait for their own go.
    const alone = await run(s, {
      adHoc: {
        ...fields,
        title: "More notes",
        acceptance: [{ ...fields.acceptance[0], id: "N2" }],
      },
    });
    expect(alone.loop.phases).toEqual(["P4"]);
    expect(alone.outcome.done).toEqual(["P4"]);
    expect(s.plan()?.phases.map((p) => [p.id, p.state])).toEqual([
      ["P3", "done"],
      ["P4", "done"],
      ["P1", "pending"],
      ["P2", "pending"],
    ]);
    expect(calls("plan")).toHaveLength(0);
    // The phase's scope, then the agent view of its context as JSON.
    const implement = JSON.parse(
      calls("implement", "P3")[0].prompt.split("\n\n").at(-1) ?? "",
    );
    expect(implement.context.item).toMatchObject({
      id: "P3",
      goal: "notes.txt exists",
      design: [],
      files: [],
    });
    expect(calls("code-review", "P3")[0].prompt).toContain(
      "No files are owned exclusively",
    );
    expect(git(s.worktree, "show", `${s.state("P3")?.commit}:notes.txt`)).toBe(
      "P3",
    );
  });

  const FINAL = "final acceptance after P2";
  const finals = (s: Setup) =>
    journalEvents(s.repo, s.key).filter((e) => e.type === "final-acceptance");
  /** What was decided about failed final acceptances, each as it is recorded. */
  const settled = (s: Setup) =>
    loadDecisions(s.repo, s.key).filter((d) =>
      d.source.startsWith("final acceptance after "),
    );
  const told = (s: Setup) =>
    s.notices().filter((line) => /^D\d+: Final acceptance after /.test(line));
  const report = (s: Setup) =>
    fs.readFileSync(path.join(objectiveDir(s.repo, s.key), "report.md"), {
      encoding: "utf8",
    });

  describe("a fix phase that changed nothing", () => {
    /** The first inspection finds R2 and the outcome short; P3 only answers. */
    const answers = (
      look: Partial<Assessment>,
      met = false,
      more: Script = {},
    ) => {
      let looks = 0;
      const script: Script = met
        ? {}
        : {
            unmet: ["R2"],
            blockers: [
              { briefId: "outcome", problem: "crashes", by: "reading" },
            ],
          };
      script.hook = (request, { item }) => {
        if (request.stage === "verify" && looks++ === 1)
          return {
            coverage: [],
            differences: [],
            conflicts: [],
            history: [],
            blockers: [],
            ...look,
          };
        if (request.stage !== "implement") return undefined;
        if ((item as { id: string }).id !== "P3") return undefined;
        return {
          message: "fix: nothing",
          summary: "b.txt was there all along",
          declines: [],
          status: "done",
          questions: [],
          readings: [],
        };
      };
      return scripted({ ...script, ...more });
    };
    const runs = () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orca-look-"));
      cleanups.push(() =>
        fs.rmSync(directory, { recursive: true, force: true }),
      );
      const log = path.join(directory, "ran");
      const ran = () =>
        fs.existsSync(log) ? fs.readFileSync(log, "utf8").length : 0;
      return { log, ran };
    };
    const count = (log: string, more = "") => [
      {
        id: "slow",
        run: `printf x >> '${log}'${more}`,
        timeout: 60,
        gate: "final",
      },
    ];
    const met = {
      coverage: [
        { briefId: "R2", met: true, evidence: "it is", by: "reading" as const },
      ],
      open: [{ id: "O1", gone: true, evidence: "it runs" }],
    };

    it("has only what was open judged again, with what it reported, and no check run", async () => {
      const { log, ran } = runs();
      const { agent, calls } = answers(met);
      const s = await setup(agent, { final: count(log) });
      expect((await run(s)).outcome).toMatchObject({
        done: ["P1", "P2", "P3"],
        reason: "Every phase is done and final acceptance passed",
      });
      expect(s.state("P3")?.commit).toBe(s.state("P2")?.commit);
      expect(ran()).toBe(1);
      expect(calls("verify")).toHaveLength(2);
      const second = calls("verify")[1];
      expect(contextOf(second)).toMatchObject({
        judge: ["R2"],
        open: [{ id: "O1", about: "outcome", what: "crashes" }],
        after: "P3",
      });
      expect(second.prompt).toContain("Fix phase P3 was to repair that");
      expect(second.prompt).toContain("- O1, under outcome: crashes");
      expect(JSON.stringify(contextOf(second).reports)).toContain(
        "b.txt was there all along",
      );
    });

    it("leaves out what no new commit can put right, which stays open as it was judged", async () => {
      const { agent, calls } = answers(met, false, {
        ...{ unmet: ["R2", "C1"], past: ["C1"] },
      });
      const s = await setup(agent);
      const { reason } = (await run(s)).outcome;
      expect(reason).toContain("Final acceptance failed: C1 unmet");
      expect(reason).toContain("no new commit can undo what is past");
      expect(contextOf(calls("verify")[1]).judge).toEqual(["R2"]);
      expect(calls("verify")).toHaveLength(2);
    });

    it("asks no second look about a decision that no new commit could meet, and keeps it open", async () => {
      let looks = 0;
      const open: object[] = [];
      const { agent, calls } = answers(met, false, { unmet: ["R2"] });
      const s = await setup((request) =>
        agent(request).then((value) => {
          if (request.stage !== "verify") return value;
          const answer = value as Assessment;
          if (looks++ === 0)
            answer.coverage.push({
              ...{ briefId: "D1", met: false, by: "reading" },
              ...{ evidence: "a test run was skipped", remedy: "none" },
            });
          // It would say of whatever it is asked about that it is gone.
          else {
            const asked = contextOf(request).open as { id: string }[];
            open.push(...asked);
            answer.open = asked.map(({ id }) => ({
              ...{ id, gone: true, evidence: "gone" },
            }));
          }
          return value;
        }),
      );
      const { reason } = (await run(s)).outcome;
      expect(calls("verify")).toHaveLength(2);
      expect(contextOf(calls("verify")[1]).judge).toEqual(["R2"]);
      expect(open).toMatchObject([{ about: "outcome" }]);
      expect(reason).toContain("Final acceptance failed: D1");
      expect(s.state("P3")?.commit).toBe(s.state("P2")?.commit);
    });

    it("ends the build with what the second look leaves open", async () => {
      const { log, ran } = runs();
      const { agent, calls } = answers({ coverage: met.coverage });
      const s = await setup(agent, { final: count(log) });
      expect((await run(s)).outcome.reason).toContain(
        "Final acceptance failed: outcome: crashes. No further fix phase: a fix phase of this build was for outcome already",
      );
      expect([ran(), calls("verify").length]).toEqual([1, 2]);
      // The user's next start judges all of it.
      const verdicts = calls("verify").length;
      await run(s, { finalOnly: true, resume: true });
      expect(ran()).toBe(2);
      expect(contextOf(calls("verify")[verdicts])).not.toHaveProperty("after");
    });

    it("runs a red command once more, and says of one that is green now that it was red", async () => {
      const { log, ran } = runs();
      const { agent } = answers(met);
      // Red in both runs of the acceptance, green in the fix phase and after.
      const s = await setup(agent, {
        final: count(log, `; test $(wc -c < '${log}') -gt 2 || exit 3`),
      });
      expect((await run(s)).outcome.reason).toBe(
        "Every phase is done and final acceptance passed. Passed only when run again: slow (the first run ended with exit code 3)",
      );
      // Two there, one in the fix phase, and one now.
      expect(ran()).toBe(4);
    });

    it("keeps what the first look said of a finding that a phase was committed with", async () => {
      const { agent, calls } = answers(met, false, {
        review: (key) => (key === "P1" ? [high()] : []),
        found: () => [{ id: "P1-1", gone: true, evidence: "it reads P1" }],
      });
      const s = await setup(agent);
      s.judge.choose = answer((_title, ids) =>
        ids.find((id) => id === "commit"),
      );
      expect((await run(s)).outcome.reason).toBe(
        "Every phase is done and final acceptance passed",
      );
      expect(contextOf(calls("verify")[1]).open).toEqual([
        { id: "O1", about: "outcome", what: "crashes" },
      ]);
      expect(loadReport(s.repo, s.key).deliverable.state).toBe("verified");
    });

    it("asks again of a finding that a phase was committed with, while none says that it is gone", async () => {
      const gone = { id: "P1-1", gone: true, evidence: "it reads P1" };
      const { agent, calls } = answers(
        { ...met, open: [...met.open, gone] },
        false,
        { review: (key) => (key === "P1" ? [high()] : []), found: () => [] },
      );
      const s = await setup(agent);
      s.judge.choose = answer((_title, ids) =>
        ids.find((id) => id === "commit"),
      );
      expect((await run(s)).outcome.reason).toBe(
        "Every phase is done and final acceptance passed",
      );
      const { open } = contextOf(calls("verify")[1]) as { open: object[] };
      expect(open).toMatchObject([{ id: "P1-1" }, { id: "O1" }]);
      expect(loadReport(s.repo, s.key).deliverable.state).toBe("verified");
    });

    it("judges all of it again once a decision asks for something else, in the same words", async () => {
      const { agent, calls } = answers({});
      const s = await setup(agent);
      const decision = (question: string, id?: string) =>
        saveDecision(s.repo, s.key, {
          ...(id ? { id } : {}),
          question,
          state: "decided",
          options: [],
          decision: "30 seconds",
          source: "discussion",
        } as Parameters<typeof saveDecision>[2]);
      const { id } = decision("How long may an upload take?");
      await run(s, { until: "P2" });
      decision("How long may an upload or a download take?", id);
      await run(s);
      expect(contextOf(calls("verify")[1])).not.toHaveProperty("after");
    });

    it("runs all of it once something was red on another commit since", async () => {
      const { log, ran } = runs();
      const { agent, calls } = answers({});
      const s = await setup(agent, { final: count(log) });
      await run(s, { until: "P2" });
      const other = path.join(
        objectiveDir(s.repo, s.key),
        "loop/final/0123456789ab-1/verification/final.json",
      );
      fs.mkdirSync(path.dirname(other), { recursive: true });
      const red = { id: "slow", ok: false, detail: "" };
      fs.writeFileSync(other, JSON.stringify([red]));
      await run(s);
      expect(contextOf(calls("verify")[1])).not.toHaveProperty("after");
      expect(ran()).toBe(2);
    });

    it("leaves a second look behind that was cut off as it began, once something was red since", async () => {
      const { log, ran } = runs();
      const { agent, calls } = answers({});
      let loop: ActiveLoop | undefined;
      let seen = 0;
      const s = await setup(
        (request) => {
          if (request.stage === "verify" && ++seen === 2) {
            loop?.stop("now");
            throw new Error("killed");
          }
          return agent(request);
        },
        { final: count(log) },
      );
      loop = await s.executor.start(s.ctx, s.repo, s.key);
      await loop.done;
      const root = path.join(loopDir(s.repo, s.key), "final");
      const second = fs.readdirSync(root).find((name) => name.endsWith("-2"));
      const contract = path.join(root, String(second), "contract.json");
      expect(fs.readFileSync(contract, "utf8")).toContain('"again"');
      // As it is before it wrote anything else.
      for (const name of fs.readdirSync(path.dirname(contract)))
        if (!["contract.json", "manifest.json"].includes(name))
          fs.rmSync(path.join(root, String(second), name), { recursive: true });
      const other = path.join(root, "0123456789ab-1/verification/final.json");
      fs.mkdirSync(path.dirname(other), { recursive: true });
      fs.writeFileSync(
        other,
        JSON.stringify([{ id: "slow", ok: false, detail: "" }]),
      );
      await run(s);
      expect(fs.readdirSync(root).some((name) => name.endsWith("-3"))).toBe(
        true,
      );
      expect(contextOf(calls("verify")[1])).not.toHaveProperty("after");
      expect(ran()).toBeGreaterThan(1);
    });

    it.each(["before the second look", "in it"])(
      "takes nothing over from what an older Orca's inspector answered: %s",
      async (when) => {
        const { log } = runs();
        const { agent, calls } = answers({});
        let loop: ActiveLoop | undefined;
        let seen = 0;
        const s = await setup(
          (request) => {
            if (
              request.stage === "verify" &&
              ++seen === 2 &&
              when === "in it"
            ) {
              loop?.stop("now");
              throw new Error("killed");
            }
            return agent(request);
          },
          { final: count(log) },
        );
        if (when === "in it") {
          loop = await s.executor.start(s.ctx, s.repo, s.key);
          await loop.done;
        } else await run(s, { until: "P2" });
        const root = path.join(loopDir(s.repo, s.key), "final");
        const first = fs.readdirSync(root).find((name) => name.endsWith("-1"));
        const journal = path.join(root, String(first), "events.jsonl");
        fs.writeFileSync(
          journal,
          fs
            .readFileSync(journal, "utf8")
            .replaceAll("final/appraisal", "final/verdict"),
        );
        await run(s);
        expect(contextOf(calls("verify")[1])).not.toHaveProperty("after");
        const next = when === "in it" ? "-3" : "-2";
        expect(fs.readdirSync(root).some((n) => n.endsWith(next))).toBe(true);
      },
    );

    it("runs all of it once the base is another", async () => {
      const { log, ran } = runs();
      const { agent, calls } = answers(met);
      const s = await setup(agent, {
        final: [{ ...count(log)[0], paths: ["README.md"] }],
      });
      await run(s, { until: "P2" });
      expect(ran()).toBe(0);
      const built = String(s.state("P1")?.commit);
      git(s.bare.commonDir, "update-ref", "refs/heads/main", built);
      await run(s);
      // By what the new one has, the check is left out all the same.
      const second = contextOf(calls("verify")[1]);
      expect(second).not.toHaveProperty("after");
      expect(JSON.stringify(second.notRun)).toContain(
        `since the base ${built.slice(0, 12)}`,
      );
      expect(ran()).toBe(0);
    });

    it("asks nobody when a red command was all, and is green now", async () => {
      const { log, ran } = runs();
      const { agent, calls } = answers({}, true);
      const s = await setup(agent, {
        final: count(log, `; test $(wc -c < '${log}') -gt 2 || exit 3`),
      });
      expect((await run(s)).outcome.reason).toContain(
        "final acceptance passed. Passed only when run again: slow",
      );
      expect([ran(), calls("verify").length]).toEqual([4, 1]);
    });

    it.each([
      // The other check has its paths and what it read there: left out by that.
      ["a command", "test -d .", "test -d . && true", 1],
      ["what a check reads", '"paths":["a.txt"]', '"paths":["b.txt"]', 2],
      [
        "a time limit",
        '"timeout":60,"gate":"final"',
        '"timeout":50,"gate":"final"',
        1,
      ],
    ])(
      "has all of it judged again when %s changed",
      async (_, from, to, times) => {
        const { log, ran } = runs();
        const { agent, calls } = answers({});
        const s = await setup(agent, {
          final: [{ ...count(log)[0], paths: ["a.txt"] }],
        });
        // It ends with the fix phase to be built.
        await run(s, { until: "P2" });
        expect([ran(), s.state("P3")?.state]).toEqual([1, "pending"]);
        const file = path.join(s.repo.root, ".orca", "checks.json");
        const text = fs.readFileSync(file, "utf8");
        const changed = JSON.stringify(JSON.parse(text)).replace(from, to);
        expect(changed).toContain(to);
        fs.writeFileSync(file, changed);
        await run(s);
        expect(contextOf(calls("verify")[1])).not.toHaveProperty("after");
        expect(ran()).toBe(times);
      },
    );
  });

  it("adds a fix phase for a gap, builds it, and verifies again", async () => {
    const script: Script = { unmet: ["R2"] };
    script.hook = (request, { item }) => {
      // Delivered by the fix phase.
      if (request.stage === "implement" && (item as { id: string }).id === "P3")
        script.unmet = [];
      return undefined;
    };
    const { agent, calls } = scripted(script);
    const s = await setup(agent);
    const { outcome } = await run(s);
    expect(s.judge.choose).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      done: ["P1", "P2", "P3"],
      reason: "Every phase is done and final acceptance passed",
    });
    expect(s.state("P3")).toMatchObject({
      source: "verify",
      title: "Fix R2 after P2",
      requirements: ["R2"],
      acceptance: [{ id: "P3-A2" }],
      goal: expect.stringContaining("R2 unmet: R2"),
    });
    expect(
      journalEvents(s.repo, s.key).find((e) => e.type === "phase-added")?.data,
    ).toEqual({
      id: "P3",
      source: "verify",
      open: ["R2"],
      decision: settled(s)[0].id,
    });
    // Orca's own decision, told once.
    const [decision, ...more] = settled(s);
    expect(more).toEqual([]);
    expect(decision).toMatchObject({
      state: "decided",
      source: FINAL,
      question: "Final acceptance after P2 failed: R2 unmet (Deliver b.txt)",
      decision: "Add a fix phase for R2",
      why: "fix phase 1 of at most 2",
      own: {
        by: "default",
        behavior: false,
        instead: ["Finish the build: the deliverable is unverified"],
      },
    });
    expect(told(s)).toEqual([
      `${decision.id}: Final acceptance after P2 failed: R2 unmet (Deliver b.txt) → Add a fix phase for R2 · fix phase 1 of at most 2`,
    ]);
    // It is how one was settled, and direction for nobody.
    for (const request of [
      ...calls("implement", "P3"),
      ...calls("code-review", "P3"),
      calls("verify")[1],
    ])
      expect(request.prompt).not.toContain("Add a fix phase for R2");
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "verified",
    });
    // What was added for it is in the fix phase's commit.
    expect(decision.own?.commit).toBe(s.state("P3")?.commit);
    expect(lastWords(s)[0]).toBe("Finished · Two files");
    expect(report(s)).toMatch(
      /^# Report: Two files\n\nThe last build: Finished\n\n## Decided for you\n/,
    );
  });

  it("finishes as unverified once a fix phase did not resolve what it was for, and tries anew only when the user starts it", async () => {
    const script: Script = { unmet: ["R2"] };
    const { agent, calls } = scripted(script);
    const s = await setup(agent);
    const { outcome } = await run(s);
    expect(s.judge.choose).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ done: ["P1", "P2", "P3"], level: "info" });
    expect(outcome.reason).toBe(
      "Every phase is done, and the deliverable is unverified. Final acceptance failed: R2 unmet (Deliver b.txt). No further fix phase: a fix phase of this build was for R2 already, and did not resolve it. All that is open is in the report; /obj start runs final acceptance again",
    );
    const tip = s.state("P3")?.commit;
    expect(finals(s).map((e) => e.data)).toEqual([
      { commit: tip, passed: false, intent: expect.any(String) },
    ]);
    expect(settled(s).map((d) => d.decision)).toEqual([
      "Add a fix phase for R2",
      "Finish the build: the deliverable is unverified",
    ]);
    expect(told(s)).toHaveLength(2);
    expect(lastWords(s)[0]).toBe(
      "Finished, not verified: 1 defect · Two files",
    );
    expect(lastWords(s).slice(2, 5)).toEqual([
      "Wrong in the product:",
      "  R2 unmet (Deliver b.txt): R2",
      "Decided for you: 2",
    ]);
    expect(lastWords(s).at(-1)).toBe(
      "/obj start runs the final acceptance again",
    );
    expect(loadReport(s.repo, s.key)).toMatchObject({
      deliverable: {
        state: "unverified",
        phase: "P3",
        commit: tip,
        why: "final acceptance failed: R2 unmet (Deliver b.txt)",
      },
      final: { commit: tip, open: ["R2 unmet (Deliver b.txt): R2"], minor: [] },
    });
    expect(report(s)).toContain(
      `## Open at final acceptance on ${tip?.slice(0, 7)}\n\nWrong in the product:\n\n- R2 unmet (Deliver b.txt): R2\n`,
    );
    // Whoever would publish it reads what it is.
    const records = loadRecords(s.repo, s.key);
    expect(verdict(records.report, records.verification)).toBe(
      `unverified — P3 (${tip?.slice(0, 7)}) final acceptance failed: R2 unmet (Deliver b.txt)`,
    );
    expect(stateOf(records)).toBe("idle");
    expect(
      journalEvents(s.repo, s.key).findLast(
        (e) => e.type === "executor-stopped",
      )?.data,
    ).toMatchObject({ cause: "unverified" });

    // The user starts it again: it is judged anew, and may have a fix phase again.
    script.hook = (request, { item }) => {
      if (request.stage === "implement" && (item as { id: string }).id === "P4")
        script.unmet = [];
      return undefined;
    };
    const again = await run(s);
    expect(again.outcome).toMatchObject({
      done: ["P4"],
      reason: "Every phase is done and final acceptance passed",
    });
    expect(calls("verify")).toHaveLength(4);
    // Nobody had accepted what was open: a later pass restores it.
    expect(loadReport(s.repo, s.key)).toMatchObject({
      deliverable: { state: "verified", restored: { phase: "P3" } },
      final: { commit: s.state("P4")?.commit, open: [] },
    });
    expect(report(s)).not.toContain("Open at final acceptance");
    // What the first one decided was told by it.
    expect(lastWords(s)[0]).toBe("Finished · Two files");
    expect(lastWords(s).slice(2, 5)).toEqual([
      "Decided for you: 1",
      expect.stringContaining("Add a fix phase for R2"),
      "Decided for you in earlier builds: 2",
    ]);
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "Every phase is done; nothing to run",
    );
  });

  it("adds two fix phases at most, though each acceptance finds something else", async () => {
    const script: Script = {};
    const found = ["R1", "R2", "G7", "R1"];
    script.hook = (request) => {
      if (request.stage === "verify") script.unmet = [found.shift() ?? ""];
      return undefined;
    };
    const { agent, calls } = scripted(script);
    const s = await setup(agent);
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2", "P3", "P4"]);
    expect(outcome.reason).toContain(
      "Final acceptance failed: spec: G7 Own name. No further fix phase: this build added its 2 fix phases already",
    );
    expect(calls("verify")).toHaveLength(3);
    expect(s.plan()?.phases).toHaveLength(4);
    expect(loadReport(s.repo, s.key).deliverable.state).toBe("unverified");
  });

  it.each([
    ["saveDecision", objectiveStore.saveDecision],
    ["addAdHocPhase", objectiveStore.addAdHocPhase],
    // Without a fix phase it is the end, which its report comes before.
    ["saveReport", objectiveStore.saveReport],
  ] as const)(
    "settles a final acceptance once that was cut off at %s",
    async (at, original) => {
      const script: Script = {
        unmet: ["R2"],
        ...(at === "saveReport"
          ? { conflicts: [{ ids: ["R2", "D1"], why: "nothing can meet both" }] }
          : {}),
      };
      const { agent, calls } = scripted(script);
      const s = await setup(agent);
      expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
      const spy = vi.spyOn(objectiveStore, at) as unknown as ReturnType<
        typeof vi.fn
      >;
      try {
        spy.mockImplementation((...args: unknown[]) => {
          // A phase's own report is none of this.
          if (at === "saveReport" && !(args[2] as { final?: object }).final)
            return (original as (...args: unknown[]) => unknown)(...args);
          throw new Error("gone");
        });
        const { outcome } = await run(s);
        expect(outcome).toMatchObject({ reason: "gone", level: "error" });
      } finally {
        spy.mockRestore();
      }
      expect(calls("verify")).toHaveLength(1);
      expect(finals(s)).toEqual([]);
      expect(s.plan()?.phases).toHaveLength(2);
      // Decided before anything came of it.
      const [directory] = fs
        .readdirSync(path.join(loopDir(s.repo, s.key), "final"))
        .map((name) => path.join(loopDir(s.repo, s.key), "final", name));
      const made = () =>
        events(directory).filter((e) => e.type === "decision-made");
      expect(made()).toHaveLength(1);

      const { outcome } = await run(s, { resume: true });
      const fixes = at !== "saveReport";
      expect(outcome.done).toEqual(fixes ? ["P3"] : []);
      expect(outcome.reason).toContain("the deliverable is unverified");
      // The same attempt went on: judged, decided, recorded and told once.
      expect(calls("verify")).toHaveLength(fixes ? 2 : 1);
      expect(made()).toHaveLength(1);
      expect(settled(s)).toHaveLength(fixes ? 2 : 1);
      expect(told(s)).toHaveLength(fixes ? 2 : 1);
      expect(s.plan()?.phases).toHaveLength(fixes ? 3 : 2);
    },
  );

  it.each(["restoreDeliverable", "settleFinalAcceptance"] as const)(
    "verifies a deliverable that was unverified though the pass was cut off at %s",
    async (at) => {
      const script: Script = {
        unmet: ["R2"],
        conflicts: [{ ids: ["R2", "D1"], why: "nothing can meet both" }],
      };
      const { agent, calls } = scripted(script);
      const s = await setup(agent);
      await run(s);
      const state = () => loadReport(s.repo, s.key).deliverable.state;
      expect(state()).toBe("unverified");
      script.unmet = [];
      script.conflicts = [];
      const spy = vi.spyOn(objectiveStore, at).mockImplementation(() => {
        throw new Error("gone");
      });
      try {
        expect((await run(s)).outcome.reason).toBe("gone");
      } finally {
        spy.mockRestore();
      }
      const { outcome } = await run(s);
      expect(outcome.reason).toBe(
        "Every phase is done and final acceptance passed",
      );
      expect(state()).toBe("verified");
      expect(
        finals(s).map((e) => (e.data as { passed: boolean }).passed),
      ).toEqual(
        at === "settleFinalAcceptance" ? [false, true] : [false, true, true],
      );
      // From the same attempt: nobody was asked again.
      expect(calls("verify")).toHaveLength(2);
    },
  );

  it("says nothing of an earlier commit's acceptance where one of another commit is stopped", async () => {
    let loop: ActiveLoop | undefined;
    const { agent } = scripted({
      unmet: ["R2"],
      conflicts: [{ ids: ["R2", "D1"], why: "nothing can meet both" }],
      hook: (request) => {
        if (!loop || request.stage !== "verify") return;
        loop.stop("now");
        throw new Error("killed");
      },
    });
    const s = await setup(agent);
    await run(s);
    const judged = git(s.worktree, "rev-parse", "HEAD").slice(0, 7);
    expect(lastWords(s)).toContain("Contradicts itself:");
    git(s.worktree, "commit", "--allow-empty", "-m", "fix: by hand");
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    expect(lastWords(s)[0]).toBe(
      "Stopped in the final acceptance, not verified · Two files",
    );
    // What is known of the delivery is said of the commit it was found on.
    expect(lastWords(s)[3]).toBe("Not verified:");
    expect(lastWords(s)[4]).toMatch(
      new RegExp(`^  P2 \\(${judged}\\) final acceptance failed: `),
    );
  });

  it("comes back to a pass that an older Orca restored and was cut off before it settled", async () => {
    const script: Script = {
      unmet: ["R2"],
      conflicts: [{ ids: ["R2", "D1"], why: "nothing can meet both" }],
    };
    const { agent } = scripted(script);
    const s = await setup(agent);
    await run(s);
    script.unmet = [];
    script.conflicts = [];
    objectiveStore.restoreDeliverable(s.repo, s.key, SHA);
    expect((await run(s)).outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
  });

  it("records nothing of a final acceptance that is stopped while it is settled", async () => {
    const { agent, calls } = scripted({ unmet: ["R2"] });
    const s = await setup(agent);
    const { exec: whole } = s.pi;
    const loop = await s.executor.start(s.ctx, s.repo, s.key);
    // The last look at the tip, once the workflow has ended.
    s.pi.exec = async (command, args, options) => {
      if (args.join(" ") === "rev-parse HEAD" && calls("verify").length)
        loop.stop("now");
      return whole(command, args, options);
    };
    const outcome = await loop.done;
    s.pi.exec = whole;
    expect(outcome.reason).toBe(
      "Stopped during final acceptance; no verdict is recorded, and the next /obj start goes on after the checks that had finished",
    );
    expect(finals(s)).toEqual([]);
    expect(settled(s)).toEqual([]);
    expect(told(s)).toEqual([]);
    expect(s.plan()?.phases).toHaveLength(2);
    // The next start goes on with what the verifier said.
    expect((await run(s)).outcome.done).toEqual(["P3"]);
    expect(settled(s)).toHaveLength(2);
  });

  it("records nothing of a final acceptance once the build's lock is another's", async () => {
    let other: ReturnType<typeof acquireOwnership> | undefined;
    const { agent } = scripted({
      unmet: ["R2"],
      hook: (request) => {
        if (request.stage !== "verify") return undefined;
        const lock = executorLock(s.repo, s.key);
        fs.rmSync(lock, { recursive: true });
        other = acquireOwnership(lock);
        return undefined;
      },
    });
    const s = await setup(agent);
    const { outcome } = await run(s);
    other?.release();
    expect(outcome.reason).toContain("This build lost its lock");
    expect(settled(s)).toEqual([]);
    expect(told(s)).toEqual([]);
    expect(s.plan()?.phases).toHaveLength(2);
    expect(loadRecords(s.repo, s.key).verification).toEqual({ pending: true });
  });

  it("adds no fix phase for a conflict that only a changed spec resolves", async () => {
    const { agent, calls } = scripted({
      unmet: ["G7"],
      conflicts: [{ ids: ["G7", "D1"], why: "the code follows D1" }],
      blockers: [{ briefId: "D1", problem: "a row is lost", by: "reading" }],
    });
    const s = await setup(agent);
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    expect(outcome.reason).toContain(
      "No further fix phase: only a changed spec resolves what is open",
    );
    expect(calls("verify")).toHaveLength(1);
    expect(report(s)).toContain(
      "Contradicts itself:\n\n- G7, D1: the code follows D1 (only a changed spec resolves it). spec: G7 Own name: G7\n",
    );
    // That G7 is not met is no defect beside it; what is wrong besides is one.
    expect(report(s)).toContain("not verified: 1 defect and 1 contradiction\n");
    expect(report(s)).toContain("in the product:\n\n- D1: a row is lost\n");
    // Nothing waits for the user.
    expect(
      loadDecisions(s.repo, s.key).filter((d) => d.state === "open"),
    ).toEqual([]);
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("idle");
    // They settle it in the decision, which is direction from then on.
    const [ruled] = settled(s);
    decide(s.repo, s.key, {
      id: ruled.id,
      state: "decided",
      decision: "D1 replaces G7",
    });
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("verify");
    await run(s);
    expect(calls("verify")[1].prompt).toContain("D1 replaces G7");
  });

  const fault = {
    ids: ["C1"],
    problem: "the message names a tool as an author, which AGENTS.md forbids.",
    commits: [SHA, "c".repeat(40)],
  };
  it("adds no fix phase for what is wrong in the commits, and tells the user what it takes", async () => {
    const { agent, calls } = scripted({
      ...{ unmet: ["C1"], past: ["C1"], history: [fault] },
    });
    const s = await setup(agent);
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    expect(outcome.reason).toContain(
      "No further fix phase: only a rewrite of the branch's history puts right what is wrong in its commits.",
    );
    expect(calls("verify")).toHaveLength(1);
    const line = `C1 (Write nothing outside a.txt and b.txt): the message names a tool as an author, which AGENTS.md forbids. No new commit puts this right, since it is in what is already committed (${SHA}, ${"c".repeat(40)}): it takes a rewrite of the branch's history, which is yours to decide. C1 unmet (Write nothing outside a.txt and b.txt): C1`;
    expect(loadReport(s.repo, s.key)).toMatchObject({
      deliverable: { state: "unverified", restorable: true },
      final: { open: [line], kinds: ["history"] },
    });
    expect(report(s)).toContain(`- ${line}`);
    expect(report(s)).not.toContain("only a changed spec");
    expect(
      loadDecisions(s.repo, s.key).filter((d) => d.state === "open"),
    ).toEqual([]);
  });

  it("adds no fix phase for what was done while building, and says that it is the user's to decide", async () => {
    const { agent, calls } = scripted({ unmet: ["C1"], past: ["C1"] });
    const s = await setup(agent);
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    expect(calls("verify")).toHaveLength(1);
    expect(loadReport(s.repo, s.key)).toMatchObject({
      deliverable: { state: "unverified", restorable: true },
      final: {
        kinds: ["history"],
        open: [
          "C1 unmet (Write nothing outside a.txt and b.txt): C1. No new commit puts this right: what comes of it is yours to decide",
        ],
      },
    });
    expect(report(s)).toContain("No new commit can put right:\n");
  });

  it("ends with a check that is red for the commits alone, which stays red in the report", async () => {
    const script: Script = {
      history: [{ ...fault, ids: ["outcome"], checks: ["e2e"] }],
    };
    const { agent, calls } = scripted(script);
    const s = await setup(agent, { e2e: "false" });
    const { outcome } = await run(s);
    expect(calls("verify")).toHaveLength(1);
    expect(s.plan()?.phases).toHaveLength(2);
    expect(outcome.reason).toContain("Final acceptance failed: check e2e");
    expect(outcome.reason).toContain("only a rewrite of the branch's history");
    const { final, deliverable } = loadReport(s.repo, s.key);
    expect(deliverable.state).toBe("unverified");
    expect(final?.kinds).toEqual(["check", "history"]);
    expect(final?.open).toEqual([
      "Check e2e is red",
      expect.stringMatching(/Red for this alone: e2e$/),
    ]);
  });

  it("repairs what else is open first, and ends with the commits as they are", async () => {
    const script: Script = {
      ...{ unmet: ["C1", "R2"], past: ["C1"], history: [fault] },
      hook(request, { item }) {
        if (
          request.stage === "implement" &&
          (item as { id: string }).id === "P3"
        )
          script.unmet = ["C1"];
        return undefined;
      },
    };
    const { agent, calls } = scripted(script);
    const s = await setup(agent);
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2", "P3"]);
    expect(s.state("P3")).toMatchObject({ title: "Fix R2 after P2" });
    expect(s.state("P3")?.goal).not.toContain("author");
    expect(s.state("P4")).toBeUndefined();
    expect(calls("verify")).toHaveLength(2);
    expect(outcome.reason).toContain("only a rewrite of the branch's history");
    expect(loadReport(s.repo, s.key).final?.kinds).toEqual(["history"]);
  });

  it("settles once what is wrong in the commits after it was cut off, from the same answer", async () => {
    const { agent, calls } = scripted({
      ...{ unmet: ["C1"], past: ["C1"], history: [fault] },
    });
    const s = await setup(agent);
    const spy = vi
      .spyOn(objectiveStore, "settleFinalAcceptance")
      .mockImplementation(() => {
        throw new Error("gone");
      });
    try {
      expect((await run(s)).outcome.reason).toBe("gone");
    } finally {
      spy.mockRestore();
    }
    const { outcome } = await run(s, { resume: true });
    expect(outcome.reason).toContain("only a rewrite of the branch's history");
    expect(calls("verify")).toHaveLength(1);
    expect(settled(s)).toHaveLength(1);
    expect(finals(s)).toHaveLength(1);
    expect(s.plan()?.phases).toHaveLength(2);
    expect(loadReport(s.repo, s.key).final?.open).toHaveLength(1);
  });

  it("fails nothing for what is met in another way than the spec says, and lists it with the reason", async () => {
    const { agent } = scripted({
      differences: [
        {
          briefId: "R2",
          difference: "R2 names assertName, the test calls assertExactName",
          nothingLost: "it checks the same and more",
        },
      ],
    });
    const s = await setup(agent);
    const { outcome } = await run(s);
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(settled(s)).toEqual([]);
    const records = loadRecords(s.repo, s.key);
    expect(verdict(records.report, records.verification)).toBe("verified");
    expect(records.report.followUps).toEqual([
      {
        id: "F1",
        text: "R2 names assertName, the test calls assertExactName — nothing is lost: it checks the same and more",
        source: "final acceptance of R2",
      },
    ]);
    expect(report(s)).toContain("- F1: R2 names assertName");
  });

  /** P2 deletes what P1 delivered; `fix` says what each fix phase's implementer does. */
  const regressing = (fix: (id: string, cwd: string) => void): Script => ({
    hook: (request, context) => {
      if (request.stage !== "implement") return undefined;
      const item = context.item as { id: string; title: string };
      const cwd = request.options.cwd as string;
      if (item.id === "P1") return undefined;
      if (item.id === "P2") {
        fs.rmSync(path.join(cwd, "a.txt"));
        fs.writeFileSync(path.join(cwd, "b.txt"), "P2\n");
      } else fix(item.id, cwd);
      return {
        message: `feat: ${item.title}`,
        summary: "Wrote it",
        status: "done",
        questions: [],
        declines: [],
        readings: [],
      };
    },
  });

  it("turns a regression into a fix phase unasked, runs it in the same pass, and verifies again", async () => {
    const { agent, calls } = scripted(
      regressing((_id, cwd) =>
        fs.writeFileSync(path.join(cwd, "a.txt"), "restored\n"),
      ),
    );
    const s = await setup(agent);
    const { loop, outcome } = await run(s);
    expect(outcome).toMatchObject({
      done: ["P1", "P2", "P3"],
      reason: "Every phase is done and final acceptance passed",
    });
    expect(loop.phases).toEqual(["P1", "P2", "P3"]);
    const p3 = s.state("P3");
    expect(p3).toMatchObject({
      state: "done",
      source: "verify",
      title: "Restore A1, final after P2",
      // What P1, whose acceptance regressed, realizes.
      requirements: ["R1"],
      acceptance: [
        { id: "P3-A1", command: "test", args: ["-f", "a.txt"] },
        { id: "P3-final", command: "ls", args: ["a.txt", "b.txt"] },
      ],
    });
    expect(p3?.goal).toMatch(
      /^Final acceptance on the tip after P2 found regressions: A1, final failed/,
    );
    expect(
      journalEvents(s.repo, s.key).find((e) => e.type === "phase-added")?.data,
    ).toEqual({
      id: "P3",
      source: "verify",
      decision: settled(s)[0].id,
      open: ["check A1", "check final"],
    });
    expect(git(s.worktree, "show", `${p3?.commit}:a.txt`)).toBe("restored");
    // Only the passing acceptance is settled; the failed one recorded nothing.
    expect(finals(s).map((e) => e.data)).toEqual([
      { commit: p3?.commit, passed: true, intent: expect.any(String) },
    ]);
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "verified",
    });
    // The second acceptance runs the fix phase's commands once, as the originals.
    expect(calls("verify")).toHaveLength(2);
    expect(
      contextOf(calls("verify")[1]).checks.map((c: { id: string }) => c.id),
    ).toEqual(["lint", "e2e", "A1", "A2", "final"]);
    expect(
      fs.readFileSync(path.join(objectiveDir(s.repo, s.key), "phases.md"), {
        encoding: "utf8",
      }),
    ).toContain("· fix, from final acceptance");
  });

  it("runs the fix phase its own final acceptance added under a build approval", async () => {
    const { agent } = scripted(
      regressing((_id, cwd) =>
        fs.writeFileSync(path.join(cwd, "a.txt"), "restored\n"),
      ),
    );
    const s = await setup(agent, { plan: false });
    const planned = await planApproved(
      {
        ctx: s.ctx,
        exec,
        repo: s.repo,
        scopes: new Set(),
        agent: async (r) =>
          (r.stage === "planner" ? draft() : { findings: [] }) as never,
      },
      s.key,
    );
    if (planned.status !== "installed" || !planned.approval)
      throw new Error("Missing approval");
    const { outcome } = await run(s, { approval: planned.approval });
    expect(outcome).toMatchObject({
      done: ["P1", "P2", "P3"],
      reason: "Every phase is done and final acceptance passed",
    });
  });

  it("fixes a regression beside a conflict, keeps the conflict out of the fix, and ends unverified over it", async () => {
    const script: Script = {
      ...regressing((_id, cwd) =>
        fs.writeFileSync(path.join(cwd, "a.txt"), "restored\n"),
      ),
      conflicts: [{ ids: ["G7", "D1"], why: "the code follows D1" }],
      blockers: [
        {
          briefId: "outcome",
          problem: "b.txt is thinner than it reads",
          by: "reading" as const,
        },
      ],
    };
    const { agent, calls } = scripted(script);
    const s = await setup(agent);
    const { outcome } = await run(s);
    const p3 = s.state("P3");
    expect(p3).toMatchObject({
      source: "verify",
      // P1 owns A1 and realizes G7: neither is touched.
      title: "Fix final, outcome after P2",
      design: [],
      acceptance: [{ id: "P3-final" }],
    });
    expect(p3?.goal).toContain("b.txt is thinner than it reads");
    // No fix phase picks a side of a conflict: its stages are told to leave it
    // alone, and never read what was said of it, nor the decision that recorded the failure.
    const sent = [...calls("implement", "P3"), ...calls("code-review", "P3")];
    expect(sent.length).toBeGreaterThan(1);
    for (const request of sent) {
      expect(request.prompt).toContain("what the spec says in G7, D1: leave");
      expect(request.prompt).not.toContain("the code follows D1");
      expect(request.prompt).not.toContain("P3-A1");
      expect(request.prompt).not.toContain("Final acceptance after P2 failed");
    }
    expect(outcome.done).toEqual(["P1", "P2", "P3"]);
    expect(outcome.reason).toContain(
      "Final acceptance failed: outcome: b.txt is thinner than it reads; conflict: G7, D1 — the code follows D1. No further fix phase: a fix phase of this build was for outcome already",
    );
  });

  /**
   * A `final` check that fails while a flag file outside the worktree
   * exists: the fix phase P3 restores a.txt and raises the flag, so the
   * acceptance after it finds a regression no phase's review ran; any later
   * phase lowers it.
   */
  const flagged = () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orca-flag-"));
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const flag = path.join(directory, "flag");
    const script = regressing((id, cwd) => {
      if (id === "P3") {
        fs.writeFileSync(path.join(cwd, "a.txt"), "restored\n");
        fs.writeFileSync(flag, "");
      } else {
        fs.writeFileSync(path.join(cwd, "notes.txt"), `${id}\n`);
        fs.rmSync(flag, { force: true });
      }
    });
    return { script, e2e: `test ! -e ${flag}` };
  };

  it("adds a second fix phase for a check that the first was not for", async () => {
    const { script, e2e } = flagged();
    const { agent } = scripted(script);
    const s = await setup(agent, { e2e });
    const { outcome } = await run(s);
    expect(outcome).toMatchObject({
      done: ["P1", "P2", "P3", "P4"],
      reason: "Every phase is done and final acceptance passed",
    });
    expect(s.state("P4")).toMatchObject({
      source: "verify",
      title: "Restore e2e after P3",
      requirements: [],
      acceptance: [{ id: "P4-e2e" }],
    });
    expect(settled(s).map((d) => [d.source, d.decision])).toEqual([
      [FINAL, "Add a fix phase for check A1, check final"],
      ["final acceptance after P3", "Add a fix phase for check e2e"],
    ]);
  });

  it("refuses a pending phase whose design changed, before it starts and when its turn comes", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    updateObjective(s.repo, s.key, {
      design: [
        { id: "G7", title: "Own name", text: "Each file names its path" },
      ],
    });
    const refusal =
      "G7 changed under P1: the phase was planned for the design as it read then, so it does not start. /obj start plans it again";
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      refusal,
    );
    expect(s.state("P1")?.state).toBe("pending");
    expect(
      renderDigest(loadRecords(s.repo, s.key), "ready").split("\n"),
    ).toContain("  G7 changed under P1: replan");
    // An ad-hoc phase, planned now, runs; then P1's turn comes.
    const { outcome } = await run(s, {
      adHoc: { ...notesPhase(), design: ["G7"] },
      until: "P1",
    });
    expect(outcome).toMatchObject({
      done: ["P3"],
      reason: refusal,
      level: "warning",
    });
    expect(calls("implement", "P1")).toHaveLength(0);
    expect(s.state("P1")?.state).toBe("pending");
  });

  it("stops at the ad-hoc phase as it was numbered, needs no verifier for it, and lets no stop extend it", async () => {
    const { agent } = scripted();
    const s = await setup(agent);
    const rows: string[][] = [];
    let checked = 0;
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight: async (_ctx, manifest) => {
        rows.push(Object.keys(manifest.options.models).sort());
        checked += 1;
        // Another writer takes P3 while this loop's rows are checked.
        if (checked === 1)
          addAdHocPhase(s.repo, s.key, notesPhase("Theirs", "T1"));
      },
    });
    const adHoc = notesPhase();
    await expect(
      executor.start(s.ctx, s.repo, s.key, { adHoc }),
    ).rejects.toThrow(MEANWHILE);
    const loop = await executor.start(s.ctx, s.repo, s.key, { adHoc });
    // P1 and P2 stay planned, so no final acceptance follows: its rows are
    // not asked for.
    expect(rows[0]).toEqual(["code-review", "implement"]);
    expect(loop.adHoc?.id).toBe("P4");
    expect(loop.phases).toEqual(["P4"]);
    // A stop names a phase this loop builds, or it is refused.
    for (const beyond of ["P1", "P2", "P3", "P99"])
      expect(() => loop.stop("after", beyond)).toThrow(
        `${beyond} is not a phase this build covers: it stops after P4 at the latest`,
      );
    const outcome = await loop.done;
    expect(outcome).toMatchObject({
      done: ["P4"],
      reason: "Stopped after P4 (--until)",
    });
    expect(
      s
        .plan()
        ?.phases.filter((p) => p.state !== "done")
        .map((p) => p.id)
        .sort(),
    ).toEqual(["P1", "P2", "P3"]);
    // A stop may shorten a longer loop, and only that.
    const longer = await executor.start(s.ctx, s.repo, s.key, { until: "P1" });
    expect(() => longer.stop("after", "P2")).toThrow(
      "P2 is not a phase this build covers",
    );
    longer.stop("now");
    await longer.done;
  });

  it("starts no phase on a design edited while its rows were being checked", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    let checked = 0;
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      // The first check is the loop's own, at its start; the second is P1's.
      preflight: async () => {
        checked += 1;
        if (checked === 2)
          updateObjective(s.repo, s.key, {
            design: [
              { id: "G7", title: "Own name", text: "Each file names its path" },
            ],
          });
      },
    });
    const loop = await executor.start(s.ctx, s.repo, s.key);
    expect(await loop.done).toMatchObject({
      done: [],
      reason:
        "G7 changed under P1: the phase was planned for the design as it read then, so it does not start. /obj start plans it again",
      level: "warning",
    });
    expect(s.state("P1")?.state).toBe("pending");
    expect(latestAttempt(s.repo, s.key, "P1")).toBeUndefined();
    expect(calls("implement")).toHaveLength(0);
  });

  it("creates a phase's attempt, contract included, before the phase is active", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    let loop: ActiveLoop | undefined;
    const exec = s.pi.exec;
    // Stopped at the last thing awaited before P1 starts.
    s.pi.exec = (async (...args: Parameters<typeof exec>) => {
      if (loop && args[1]?.join(" ") === "rev-parse HEAD") loop.stop("now");
      return exec(...args);
    }) as typeof exec;
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    expect((await loop.done).reason).toBe("Stopped before P1 started");
    // Neither active with no attempt of its own to resume, nor attempted.
    expect(s.state("P1")?.state).toBe("pending");
    expect(latestAttempt(s.repo, s.key, "P1")).toBeUndefined();
    s.pi.exec = exec;
    loop = undefined;
    await run(s, { until: "P1" });
    const directory = latestAttempt(s.repo, s.key, "P1") ?? "";
    expect(
      JSON.parse(
        fs.readFileSync(path.join(directory, "contract.json"), "utf8"),
      ),
    ).toMatchObject({
      generation: 9,
      item: { id: "P1", design: [{ id: "G7" }] },
    });
    expect(calls("implement", "P1")).toHaveLength(1);
  });

  it("hands the spikes a phase rests on to its implementer, and what they faked to its reviewer", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    for (const question of ["Does it name itself?", "Unrelated?"]) {
      const { id } = startSpike(s.repo, s.key, {
        question,
        minutes: 5,
        commit: "a".repeat(40),
      });
      endSpike(s.repo, s.key, id, {
        state: "done",
        verdict: "yes",
        answer: "It does",
        tried: ["a mock"],
        learned: ["names are stable"],
        limits: [],
        faked: ["the name is hardcoded"],
      });
    }
    // Evidence is in no digest: the installed plan still stands.
    const { objective } = loadRecords(s.repo, s.key);
    updateObjective(s.repo, s.key, {
      design: objective.design.map((g) => ({ ...g, evidence: ["S1"] })),
    });
    await run(s);
    const reference = {
      id: "S1",
      state: "done",
      question: "Does it name itself?",
      verdict: "yes",
      answer: "It does",
      tried: ["a mock"],
      learned: ["names are stable"],
      limits: [],
      faked: ["the name is hardcoded"],
    };
    const contract = (phase: string) =>
      JSON.parse(
        fs.readFileSync(
          path.join(latestAttempt(s.repo, s.key, phase) ?? "", "contract.json"),
          "utf8",
        ),
      );
    // Frozen with the attempt, for the phase that cites the point alone.
    expect(contract("P1").spikes).toEqual([reference]);
    expect(contract("P2")).not.toHaveProperty("spikes");
    const [implement] = calls("implement", "P1");
    expect(contextOf(implement).spikes).toEqual([reference]);
    expect(implement.prompt).toContain("## Spikes (reference, not binding)");
    expect(implement.prompt).toContain("They bind nothing: the spec decides");
    expect(implement.prompt).toContain(
      '"faked": [\n      "the name is hardcoded"',
    );
    const [review] = calls("code-review", "P1");
    expect(contextOf(review).faked).toEqual([
      { spike: "S1", faked: ["the name is hardcoded"] },
    ]);
    expect(review.prompt).toContain("## Faked in the spikes");
    expect(review.prompt).toContain('"spike": "S1"');
    expect(review.prompt).toContain('"the name is hardcoded"');
    // The reviewer gets what was faked, not the findings.
    expect(review.prompt).not.toContain("names are stable");
    for (const request of [
      ...calls("implement", "P2"),
      ...calls("code-review", "P2"),
    ]) {
      expect(contextOf(request)).not.toHaveProperty("spikes");
      expect(contextOf(request)).not.toHaveProperty("faked");
      expect(request.prompt).not.toContain("hardcoded");
    }
  });

  it("records nothing of a failure of the spec as it was", async () => {
    const { agent } = scripted({
      unmet: ["R2"],
      hook: (request) => {
        if (request.stage === "verify")
          updateObjective(s.repo, s.key, {
            design: [
              { id: "G7", title: "Own name", text: "Each file names its path" },
            ],
          });
        return undefined;
      },
    });
    const s = await setup(agent);
    const { outcome } = await run(s);
    expect(outcome).toMatchObject({
      reason: expect.stringContaining(
        "The spec or a decision changed during final acceptance",
      ),
      level: "warning",
    });
    expect(settled(s)).toEqual([]);
    expect(finals(s)).toEqual([]);
    expect(s.plan()?.phases).toHaveLength(2);
    expect(loadRecords(s.repo, s.key).verification.pending).toBe(true);
  });

  it("gives a later final acceptance no decision on an earlier one as direction", async () => {
    // Only another spec resolves it, so each acceptance is the end.
    const { agent, calls } = scripted({
      conflicts: [{ ids: ["R2", "D1"], why: "nothing can meet both" }],
    });
    const s = await setup(agent);
    await run(s);
    updateObjective(s.repo, s.key, {
      design: [
        { id: "G7", title: "Own name", text: "Each file names its path" },
      ],
    });
    await run(s);
    // Each acceptance's is its own decision, the same failure or not.
    expect(settled(s).map((d) => d.source)).toEqual([FINAL, FINAL]);
    expect(calls("verify")).toHaveLength(2);
    const prompt = calls("verify")[1].prompt;
    expect(prompt).toContain("Each file names its path");
    expect(prompt).not.toContain("Final acceptance after P2 failed");
    expect(prompt).not.toContain("Finish the build");
  });

  it("runs final acceptance again once the spec or a decision changed after it passed", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    expect((await run(s)).outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    const standing = () => {
      const records = loadRecords(s.repo, s.key);
      return [
        records.verification.pending,
        verdict(records.report, records.verification),
      ];
    };
    expect(standing()).toEqual([false, "verified"]);
    // Neither the title nor an open decision is what it was judged against.
    updateObjective(s.repo, s.key, { title: "Two files, renamed" });
    expect(standing()).toEqual([false, "verified"]);
    // The design is: the same tip is no longer verified.
    updateObjective(s.repo, s.key, {
      design: [
        { id: "G7", title: "Own name", text: "Each file names its path" },
      ],
    });
    expect(standing()).toEqual([true, "pending"]);
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("verify");
    expect(
      renderDigest(loadRecords(s.repo, s.key), "verify").split("\n").at(-1),
    ).toMatch(
      /^Final acceptance: needs to run again, since the spec or a decision changed after it last passed on [a-f0-9]{7}\. \/obj start runs it$/,
    );
    expect((await run(s)).outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(calls("verify")).toHaveLength(2);
    expect(calls("verify")[1].prompt).toContain("Each file names its path");
    expect(standing()).toEqual([false, "verified"]);
    // So is a decision, once decided.
    saveDecision(s.repo, s.key, {
      question: "Trailing newline?",
      state: "decided",
      source: "discussion",
      options: [],
      decision: "Always",
    });
    expect(standing()).toEqual([true, "pending"]);
  });

  it("runs final acceptance again without a phase that a new plan drops", async () => {
    const totals: (number | undefined)[] = [];
    const { agent, calls } = scripted({
      hook: (request) => {
        if (request.stage === "verify")
          totals.push(buildOf(s.repo, s.key)?.total);
        return undefined;
      },
    });
    const s = await setup(agent);
    await run(s);
    const verified = () => {
      const { report, verification } = loadRecords(s.repo, s.key);
      return verdict(report, verification);
    };
    expect(verified()).toBe("verified");
    const { id: by } = saveDecision(s.repo, s.key, {
      question: "Keep b.txt?",
      state: "decided",
      source: "discussion",
      options: [],
      decision: "No, drop what P2 did",
    });
    updateObjective(s.repo, s.key, {
      requirements: [{ id: "R1", text: "Deliver a.txt" }],
    });
    // By the user's own hand, as a rebase without P2 leaves it.
    git(s.worktree, "rm", "-q", "b.txt");
    git(s.worktree, "commit", "-q", "-m", "revert: b");
    const [p1, p2] = (s.plan() as InstalledPlan).phases;
    const plan = {
      ...draft([p1, { ...p2, dropped: by }]),
      finalAcceptance: [
        { id: "final", command: "ls", args: ["a.txt"], timeout: 10000 },
      ],
    };
    const before = s.plan()?.designDigests;
    installPlan(s.repo, s.key, saveProposal(s.repo, s.key, plan).number);
    expect(s.plan()?.designDigests).toEqual(before);
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("verify");
    expect(verified()).toBe("pending");
    const { outcome } = await run(s);
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(verified()).toBe("verified");
    // Said beside the id of a phase, so it has all of them.
    expect(totals).toEqual([2, 2]);
    // Built nothing, and asked of the inspector what is left.
    expect(calls("implement")).toHaveLength(2);
    const { reports, spec } = contextOf(calls("verify")[1]);
    expect(reports.map((r: { phase: string }) => r.phase)).toEqual(["P1"]);
    expect(spec.items.map((i: { id: string }) => i.id)).toEqual(["P1"]);
    // P2 was the last one done.
    expect(lastWords(s)[0]).toMatch(/^Finished/);
    expect((await phaseDetails(exec, s.repo, s.key, "P2")).join("\n")).toMatch(
      /This phase was dropped by D2\. Its work is no part of the delivery\n[\s\S]*D2 · Keep b\.txt\?/,
    );
    expect((await objectiveListing(exec, s.repo)).objectives[0]?.progress).toBe(
      "1/1",
    );
    // Reopened, the decision brings nothing back and the plan still reads.
    saveDecision(s.repo, s.key, {
      id: by,
      question: "Keep b.txt?",
      state: "open",
      source: "discussion",
      options: [],
    });
    expect(s.state("P2")).toMatchObject({ state: "done", dropped: by });
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("discussing");
    expect(verified()).toBe("pending");
  });

  /** P2 makes b.txt, which these three say may not be there. */
  const without = (command: string) => `test ! ${command} b.txt`;
  const ending = {
    lint: "test -d .",
    types: without("-f"),
    final: [
      { id: "e2e", run: "true", timeout: 60, gate: "final" },
      { id: "none", run: without("-e"), timeout: 60, gate: "final" },
    ],
  };
  const p1 = phase(1, {
    design: ["G7"],
    acceptance: [
      { id: "A1", command: "test", args: ["!", "-f", "b.txt"], timeout: 9000 },
    ],
  });
  const ran = (s: Setup, attempt: number, suite = "final") => {
    const final = path.join(loopDir(s.repo, s.key), "final");
    const name = fs
      .readdirSync(final)
      .sort((a, b) => a.length - b.length || a.localeCompare(b));
    return events(path.join(final, name[attempt])).flatMap((e) => {
      const data = e.data as { suite: string; result: { id: string } };
      return e.type === "final-ran" && data.suite === suite
        ? [data.result.id]
        : [];
    });
  };

  it("passes a plan that ends checks, the repository's too, and says that its list is out of date", async () => {
    const why = "b.txt is there now";
    const retires = [
      { check: "A1", why, ran: ["test", "!", "-f", "b.txt"] },
      { check: "types", why, ran: ["bash", "-c", ending.types] },
      { check: "none", why, ran: ["bash", "-c", ending.final[1].run] },
      // Its line is another by the time that the phase is done.
      { check: "lint", why, ran: ["bash", "-c", ending.lint] },
    ];
    const { agent, calls } = scripted();
    // Installed once the repository has the checks that it ends.
    const s = await setup(agent, { ...ending, plan: false });
    const planned = draft([p1, phase(2, { retires }), phase(3)]);
    installPlan(s.repo, s.key, saveProposal(s.repo, s.key, planned).number);
    const file = checksFile(s.repo.root);
    const other = (text: string, from: string, to: string) =>
      fs.writeFileSync(file, text.replace(from, to));
    other(fs.readFileSync(file, "utf8"), '"test -d ."', '"test -e ."');
    const { outcome } = await run(s);
    expect(outcome.reason).toMatch(
      /^Every phase is done and final acceptance passed\. The project's list of checks still has types and none, /,
    );
    expect(lastWords(s)[0]).toMatch(/^Finished · /);
    expect(lastWords(s).join("\n")).toContain(
      "Once the work is on the main branch, /obj archive takes them off the list",
    );
    // Until then each ran: the phase that ends one is the first without it.
    const checks = loadReport(s.repo, s.key).phases.map((p) =>
      p.checks.map((c) => c.id),
    );
    expect(checks).toEqual([
      ["A1", "lint", "types"],
      ["A2", "lint"],
      ["A3", "lint"],
    ]);
    expect(ran(s, 0)).toEqual(["lint", "e2e", "A2", "A3", "final"]);
    expect(s.plan()?.phases).toHaveLength(3);
    const { spec } = contextOf(calls("verify")[0]);
    expect(spec.requirements[0].acceptanceIds).toEqual(["final"]);
  });

  it("builds on where a plan ends the last check that ran after each phase", async () => {
    const s = await setup(scripted().agent, { plan: false });
    const retires = [
      { check: "lint", why: "It goes", ran: ["bash", "-c", "test -d ."] },
      { check: "A1", why: "It goes", ran: ["test", "!", "-f", "b.txt"] },
    ];
    const planned = draft([p1, phase(2, { retires }), phase(3)]);
    installPlan(s.repo, s.key, saveProposal(s.repo, s.key, planned).number);
    await run(s);
    expect(lastWords(s)[0]).toMatch(/^Finished · /);
    expect(
      loadReport(s.repo, s.key).phases.map((p) => p.checks.map((c) => c.id)),
    ).toEqual([["A1", "lint"], ["A2"], ["A3"]]);
  });

  it("holds a fix phase to no check of the repository that the acceptance before it found out of date", async () => {
    let looks = 0;
    const { agent } = scripted({
      hook: (request) =>
        request.stage === "verify" && ++looks > 1
          ? {
              coverage: ["R1", "R2", "G7", "C1"].map((briefId) => ({
                briefId,
                met: briefId !== "R1" || looks > 2,
                evidence: briefId,
                by: "reading",
              })),
              differences: [],
              conflicts: [],
              history: [],
              blockers: [],
              excused: [
                {
                  check: "types",
                  cause: "obsolete",
                  decision: "P2",
                  evidence: "P2 was to make b.txt",
                },
              ],
            }
          : undefined,
    });
    const s = await setup(agent, { lint: ending.lint });
    await run(s);
    const file = checksFile(s.repo.root);
    const list = JSON.parse(fs.readFileSync(file, "utf8"));
    list.checks.push({ ...list.checks[0], id: "types", run: ending.types });
    fs.writeFileSync(file, JSON.stringify(list));
    saveDecision(s.repo, s.key, {
      question: "Look again?",
      state: "decided",
      source: "discussion",
      options: [],
      decision: "Yes",
    });
    await run(s);
    expect(s.plan()?.phases).toHaveLength(3);
    const fix = loadReport(s.repo, s.key).phases.find((p) => p.id === "P3");
    expect(fix?.checks.map((c) => c.id)).toContain("lint");
    expect(fix?.checks.map((c) => c.id)).not.toContain("types");
  });

  it("has no fix phase for a check of the repository that a phase ended without a word, and runs it once from then on", async () => {
    const { agent } = scripted({
      hook: (request) =>
        request.stage === "verify"
          ? {
              coverage: ["R1", "R2", "G7", "C1"].map((briefId) => ({
                briefId,
                met: true,
                evidence: briefId,
                by: "reading",
              })),
              differences: [],
              conflicts: [],
              history: [],
              blockers: [],
              excused: ["none", "A1"].map((check) => ({
                check,
                cause: "obsolete",
                decision: "P2",
                evidence: "P2 was to make b.txt",
              })),
            }
          : undefined,
    });
    const s = await setup(agent, {
      final: ending.final,
      phases: [p1, phase(2)],
    });
    await run(s);
    expect(s.plan()?.phases).toHaveLength(2);
    expect(loadReport(s.repo, s.key).final?.open).toEqual([
      "check none is out of date since P2: P2 was to make b.txt",
      "check A1 is out of date since P2: P2 was to make b.txt",
    ]);
    expect(ran(s, 0, "final-again")).toEqual(["none", "A1"]);
    await run(s);
    expect(ran(s, 1)).toEqual(ran(s, 0));
    expect(ran(s, 1, "final-again")).toEqual([]);
    expect(s.plan()?.phases).toHaveLength(2);
    // Another check under the same id is none that was found out of date.
    const file = checksFile(s.repo.root);
    const list = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, list.replace("test ! -e b.txt", "test -e c.txt"));
    await run(s);
    expect(ran(s, 2, "final-again")).toEqual(["none"]);
  });

  it("repairs a repository check that a dropped phase had too, and plans the fix again once the repository has it no more", async () => {
    const s = await setup(scripted().agent, {
      plan: false,
      final: [{ id: "A1", run: "test -f a.txt", timeout: 60, gate: "final" }],
    });
    const a1 = {
      id: "A1",
      command: "bash",
      args: ["-c", "test -f a.txt"],
      timeout: 60000,
    };
    const install = (phases: InstalledPlan["phases"]) =>
      installPlan(
        s.repo,
        s.key,
        saveProposal(s.repo, s.key, {
          ...draft(phases),
          finalAcceptance: [
            { id: "final", command: "ls", args: ["b.txt"], timeout: 10000 },
          ],
        }).number,
      );
    install([phase(1, { acceptance: [a1] }), phase(2)]);
    await run(s);
    const { id: dropped } = saveDecision(s.repo, s.key, {
      question: "Keep a.txt?",
      state: "decided",
      source: "discussion",
      options: [],
      decision: "No, drop what P1 did",
    });
    updateObjective(s.repo, s.key, {
      requirements: [{ id: "R2", text: "Deliver b.txt" }],
    });
    git(s.worktree, "rm", "-q", "a.txt");
    git(s.worktree, "commit", "-q", "-m", "revert: a");
    const [p1, p2] = (s.plan() as InstalledPlan).phases;
    install([{ ...p1, dropped }, p2]);
    // The repository still asks for it, so it is red and is repaired.
    await run(s, { finalOnly: true });
    expect(s.state("P3")).toMatchObject({
      state: "pending",
      source: "verify",
      acceptance: [{ ...a1, id: "P3-A1" }],
    });
    // It asks for it no more: only the phase that was dropped did.
    const file = checksFile(s.repo.root);
    const read = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...read,
        checks: read.checks.filter((c: { id: string }) => c.id !== "A1"),
      }),
    );
    const why = `P3 still has to pass P3-A1, its copy of a check of P1, which was dropped by ${dropped}, and .orca/checks.json does not have that check any more`;
    const refused = await s.executor
      .start(s.ctx, s.repo, s.key)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(NeedsPlan);
    expect(refused).toMatchObject({ why });
    expect(s.state("P3")?.state).toBe("pending");
    // One that is in progress goes on with what it froze.
    const plan = s.plan() as InstalledPlan;
    const active = {
      ...plan,
      phases: plan.phases.map((p) =>
        p.id === "P3"
          ? {
              ...p,
              state: "active" as const,
              executor: { kind: "loop" as const },
            }
          : p,
      ),
    };
    expect(copyStop(plan, [])?.why).toBe(why);
    expect(copyStop(plan, [a1])).toBeUndefined();
    expect(copyStop(active, [])).toBeUndefined();
    // Nor does it hold up an ad-hoc phase, and what the repository calls by
    // the same name is said by the start alone.
    const records = loadRecords(s.repo, s.key);
    const more = {
      title: "More",
      goal: "More",
      design: [],
      acceptance: [{ ...a1, id: "more" }],
    };
    const other = { ...a1, id: "more", command: "other" };
    expect(adHocRefusal(records, more, new Set(), [other])).toBeUndefined();
  });

  it("leaves an interrupted final acceptance behind once its spec is obsolete", async () => {
    const { s, calls } = await interruptedVerification();
    updateObjective(s.repo, s.key, {
      design: [
        { id: "G7", title: "Own name", text: "Each file names its path" },
      ],
    });
    await run(s);
    // Not resumed on the old spec: judged again, against the design as it is.
    expect(calls("verify")).toHaveLength(2);
    expect(calls("verify")[0].prompt).toContain("Each file names itself");
    expect(calls("verify")[1].prompt).toContain("Each file names its path");
    expect(calls("verify")[1].prompt).not.toContain("Each file names itself");
    expect(
      fs.readdirSync(path.join(loopDir(s.repo, s.key), "final")),
    ).toHaveLength(2);
  });

  it("records behavior-changing readings as decided decisions", async () => {
    const { agent } = scripted({
      hook: (request, context) =>
        request.stage === "implement"
          ? (() => {
              const item = context.item as { id: string; files: string[] };
              for (const file of item.files)
                fs.writeFileSync(
                  path.join(request.options.cwd as string, file),
                  `${item.id}\n`,
                );
              return {
                message: "feat: narrow",
                summary: "Narrowed",
                status: "done",
                questions: [],
                declines: [],
                readings: [
                  {
                    question: "Should a.txt end with a newline?",
                    reading: "It does not need one",
                  },
                ],
              };
            })()
          : undefined,
    });
    const s = await setup(agent);
    await run(s, { until: "P1" });
    expect(
      loadDecisions(s.repo, s.key).find(
        (d) => d.source === "P1 (smaller scope)",
      ),
    ).toMatchObject({
      state: "decided",
      question: "Should a.txt end with a newline?",
      decision: "It does not need one",
      // Nobody asked the user.
      own: { by: "agent", behavior: true, commit: s.state("P1")?.commit },
    });
    expect(lastWords(s)[0]).toBe("Finished P1, as asked · Two files");
    expect(lastWords(s)).toContain("Decided for you: 1");
    // The chat is told as it is made, as a decision, so that a row counts it.
    const entries = () =>
      s.pi.appendEntry.mock.calls.map(
        ([, data]) => data as { text: string; closed?: string },
      );
    const ends = () =>
      entries().filter(({ text }) => text.startsWith("Finished P1, as asked"));
    const [reading] = loadDecisions(s.repo, s.key).filter(
      (d) => d.source === "P1 (smaller scope)",
    );
    expect(entries()).toContainEqual({
      level: "info",
      text: `${reading.id} · P1 · changes behavior: Should a.txt end with a newline? → It does not need one`,
      id: toldAs(s.key, reading),
      decision: reading.id,
    });
    // So the end's row says how it ended alone, until it is opened.
    expect(ends().map(({ closed }) => closed)).toEqual([
      "Finished P1, as asked · Two files",
    ]);
    // A chat that lacks the decision's row has its number in the end's.
    s.ctx.sessionManager.getEntries = () => [];
    await run(s);
    expect(
      entries()
        .findLast(({ text }) => text.includes(" · Two files\n"))
        ?.closed?.split("\n"),
    ).toContain("Decided for you: 1");
  });

  it("has a reading take the place of the one it names, and never of the user's", async () => {
    const s = await setup(scripted().agent);
    const read = (question: string, reading: string) =>
      recordReadings(s.repo, s.key, "P1", [{ question, reading }]).map(
        ({ decision, replaces }): [string, string?] => [decision.id, replaces],
      );
    const of = (id: string) => {
      const found = loadDecisions(s.repo, s.key).find((d) => d.id === id);
      if (!found) throw new Error(`No ${id}`);
      return found;
    };
    const [[first]] = read("Newline at the end?", "None");
    // The same again, by its id or its question, is nothing new.
    expect(read(first, "None")).toEqual([]);
    expect(read(`same as ${first}`, "No newline")).toEqual([]);
    const [[second, was]] = read(first, "One");
    expect(was).toBe(first);
    expect(of(second)).toMatchObject({
      question: "Newline at the end?",
      decision: "One",
    });
    expect(of(first)).toMatchObject({
      decision: "None",
      own: { replaced: second },
    });
    expect(settlesNothing(of(first))).toBe(true);
    // A crash between the two records leaves both, until the step is replayed.
    const { own: link, ...half } = of(first);
    saveDecision(s.repo, s.key, {
      ...half,
      own: { by: "agent", behavior: true, instead: [] },
    });
    read(first, "One");
    expect(of(first).own).toEqual(link);
    const [[third]] = read(`replaces ${second}`, "Two");
    // A step that is replayed records nothing twice.
    const before = loadDecisions(s.repo, s.key);
    read("Newline at the end?", "None");
    read(first, "One");
    read(`replaces ${second}`, "Two");
    expect(loadDecisions(s.repo, s.key)).toEqual(before);
    // The user's word stays, and the reading is there beside it.
    const { own: _own, ...theirs } = of(third);
    saveDecision(s.repo, s.key, {
      ...theirs,
      question: "What ends the file?",
      source: "discussion",
      decision: "Three",
    });
    // Neither does a replay bring back what they changed.
    const changed = loadDecisions(s.repo, s.key);
    expect(read(`replaces ${second}`, "Two")).toEqual([[third, second]]);
    expect(read("Newline at the end?", "None")).toEqual([[third, first]]);
    expect(loadDecisions(s.repo, s.key)).toEqual(changed);
    const [[fourth, none]] = read(third, "One");
    expect(none).toBeUndefined();
    expect(of(fourth)).toMatchObject({ decision: "One" });
    expect(of(third)).toMatchObject({ decision: "Three" });
    expect(of(third).own).toBeUndefined();
    read(third, "One");
    expect(loadDecisions(s.repo, s.key)).toHaveLength(changed.length + 1);
  });
  it.each([false, true])(
    "holds a retried phase to what its implementer read before only once the plan cites it (%s)",
    async (cited) => {
      const seen: { prompt: string; direction: string }[] = [];
      let reviewer = "";
      const { agent } = scripted({
        review: (_key, n) => (n < 2 ? [high()] : []),
        hook: (request, context) => {
          const { direction } = context.spec as { direction: object[] };
          if (request.stage === "code-review") reviewer = request.prompt;
          if (request.stage !== "implement") return;
          seen.push({
            prompt: request.prompt,
            direction: JSON.stringify(direction),
          });
          writeA(request, `P1 ${seen.length}\n`);
          return stageAnswer({
            readings:
              seen.length === 1
                ? [{ question: "Newline?", reading: "None" }]
                : [],
          });
        },
      });
      const s = await setup(agent);
      s.judge.choose = answer((_title, ids) =>
        ids.find((id) => id === "aside"),
      );
      await run(s, { until: "P1" });
      const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
      if (!open) throw new Error("missing block");
      saveDecision(s.repo, s.key, {
        ...open,
        state: "decided",
        decision: "Keep the token",
      });
      if (cited) {
        const of = loadDecisions(s.repo, s.key).find(
          (d) => d.question === "Newline?",
        );
        const file = path.join(objectiveDir(s.repo, s.key), "plan.json");
        const plan = JSON.parse(fs.readFileSync(file, "utf8"));
        plan.phases[0].decisions.push(of?.id);
        fs.writeFileSync(file, JSON.stringify(plan));
      }
      expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
      expect(seen).toHaveLength(2);
      if (cited) {
        // It binds the reviewer as well, and is not the turn's to replace.
        expect(seen[1].direction).toContain("Newline?");
        expect(reviewer).toContain("Newline?");
        expect(seen[1].prompt).not.toMatch(/D[0-9]+: Newline\? → None/);
        return;
      }
      // It is in the text of the turn, where it may be replaced, and binds no reviewer.
      expect(seen[1].prompt).toMatch(/D[0-9]+: Newline\? → None/);
      expect(seen[1].direction).toContain("Keep the token");
      expect(seen[1].direction).not.toContain("Newline?");
      expect(reviewer).toContain("Keep the token");
      expect(reviewer).not.toContain("Newline?");
    },
  );
  it("starts no blocked phase on work that was built to a reading which another took the place of", async () => {
    const { agent } = scripted({ review: () => [high()] });
    const s = await setup(agent);
    const read = (question: string, reading: string) =>
      recordReadings(s.repo, s.key, "P2", [{ question, reading }]);
    const [{ decision }] = read("Newline?", "None");
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "aside"));
    await run(s, { until: "P1" });
    const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
    if (!open) throw new Error("missing block");
    saveDecision(s.repo, s.key, {
      ...open,
      state: "decided",
      decision: "Keep the token",
    });
    read(`replaces ${decision.id}`, "One");
    await expect(run(s, { until: "P1" })).rejects.toBeInstanceOf(NeedsPlan);
  });
  it("replaces no reading of another phase, and knows what an older Orca recorded under an id", async () => {
    const s = await setup(scripted().agent);
    const read = (phase: string, question: string, reading: string) =>
      recordReadings(s.repo, s.key, phase, [{ question, reading }]);
    const [{ decision: first }] = read("P1", "Newline?", "None");
    // One that the phase's own spec rests on is as little its to replace.
    recordReadings(
      s.repo,
      s.key,
      "P1",
      [{ question: first.id, reading: "Two" }],
      [first.id],
    );
    const [beside] = read("P2", first.id, "One");
    expect(beside).toEqual({
      decision: expect.objectContaining({ question: "Newline?" }),
    });
    expect(loadDecisions(s.repo, s.key).filter((d) => d.own?.replaced)).toEqual(
      [],
    );
    // It took the id for the question.
    const old = saveDecision(s.repo, s.key, {
      question: "D1",
      state: "decided",
      source: "P2 (smaller scope)",
      options: [],
      decision: "LF",
      own: { by: "agent", behavior: true, instead: [] },
    });
    const before = loadDecisions(s.repo, s.key);
    expect(read("P2", "D1", "LF")).toEqual([{ decision: old }]);
    expect(loadDecisions(s.repo, s.key)).toEqual(before);
  });
  it("tells an implementer what it decided, in the text of its turn alone", async () => {
    let turns = 0;
    const prompts: string[] = [];
    const { agent } = scripted({
      review: (_key, n) => (n === 0 ? [high()] : []),
      hook: (request, context) => {
        if (request.stage !== "implement" && request.stage !== "repair") return;
        prompts.push(request.prompt);
        expect(JSON.stringify(context)).not.toContain("Newline at the end?");
        const cwd = request.options.cwd as string;
        fs.writeFileSync(path.join(cwd, "a.txt"), `P1 ${++turns}\n`);
        const [id] = loadDecisions(s.repo, s.key).flatMap((d) =>
          d.own ? [d.id] : [],
        );
        return stageAnswer({
          status: "done",
          questions: [],
          readings: [
            turns === 1
              ? { question: "Newline at the end?", reading: "None" }
              : { question: id, reading: "One" },
          ],
        });
      },
    });
    const s = await setup(agent);
    await run(s, { until: "P1" });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("What you decided in this phase so far");
    const own = loadDecisions(s.repo, s.key).filter((d) => d.own);
    expect(own).toHaveLength(2);
    expect(prompts[1]).toContain(`${own[0].id}: Newline at the end? → None`);
    // The one in force alone is told, and is in the phase's report.
    expect(lastWords(s)).toContain("Decided for you: 1");
    const { decisions } = loadReport(s.repo, s.key).phases[0];
    expect(decisions).toContain(own[1].id);
    expect(decisions).not.toContain(own[0].id);
  });

  it("records the commit a decision went into once, also when Orca crashed right after the commit", async () => {
    const { agent } = scripted({
      review: (key) => (key === "P1" ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "commit"));
    const failing = vi
      .spyOn(objectiveStore, "saveReport")
      .mockImplementationOnce(() => {
        throw new Error("no disk");
      });
    const own = () =>
      loadDecisions(s.repo, s.key).flatMap((d) => (d.own ? [d] : []));
    expect((await run(s, { until: "P1" })).outcome.reason).toContain("no disk");
    failing.mockRestore();
    expect(own()).toHaveLength(1);
    expect(own()[0].own?.commit).toBeUndefined();
    expect(lastWords(s)[0]).toBe("Stopped by an error in P1 · Two files");
    await run(s, { until: "P1" });
    expect(s.state("P1")?.commit).toBeDefined();
    expect(own().map((d) => d.own?.commit)).toEqual([s.state("P1")?.commit]);
    // Made, and then where it went.
    expect(
      journalEvents(s.repo, s.key).filter(
        (e) =>
          e.type === "decision" &&
          (e.data as { id: string }).id === own()[0].id,
      ),
    ).toHaveLength(2);
  });

  /** An implementer's or repair's answer with a status. */
  const stageAnswer = (fields: Record<string, unknown>) => ({
    message: "feat: Create a",
    summary: "Wrote it",
    declines: [],
    readings: [],
    status: "done",
    questions: [],
    ...fields,
  });
  const writeA = (request: StageScriptRequest, line: string) =>
    fs.writeFileSync(path.join(request.options.cwd as string, "a.txt"), line);

  it("has the implementer's questions decided and runs it again with the answers, each a decision of its own that later stages and the user are told", async () => {
    let turns = 0;
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round === 0 ? [high()] : []),
      hook: (request, context) => {
        if (request.stage !== "implement" || itemOf(context) !== "P1")
          return undefined;
        if (turns++ === 0) {
          writeA(request, "half\n");
          return stageAnswer({
            summary: "Wrote half of a.txt",
            status: "needs_input",
            questions: ["Upper or lower case?", "Tabs or spaces?"],
          });
        }
        writeA(request, "P1 lower\n");
        return stageAnswer({});
      },
    });
    const s = await setup(agent);
    const choose = vi.fn(async (title: string) =>
      title.includes("Upper") ? "Lower" : "Spaces",
    );
    s.judge.choose = choose;
    s.judge.behavior = true;
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    // Asked in words.
    expect(choose.mock.calls).toEqual([
      [
        "P1 · the implementer asks (1 of 2): Upper or lower case?\nUpper or lower case?",
        [],
      ],
      [
        "P1 · the implementer asks (2 of 2): Tabs or spaces?\nTabs or spaces?",
        [],
      ],
    ]);
    // The first turn is told how to ask, and has a status to do it with.
    const [first, second] = calls("implement", "P1");
    expect(calls("implement", "P1")).toHaveLength(2);
    expect(propertiesOf(first)).not.toHaveProperty("blockers");
    expect(propertiesOf(first)).toHaveProperty("status");
    expect(contextOf(first).asking).toContain("needs_input");
    expect(contextOf(first).smallerScope).not.toContain("blocker");
    expect(first.prompt).not.toContain("## Answered questions");
    // The second is a step of its own with the answers, over the tree as it was left.
    const answers = [
      { question: "Upper or lower case?", answer: "Lower" },
      { question: "Tabs or spaces?", answer: "Spaces" },
    ];
    expect(contextOf(second)).toMatchObject({
      answers,
      progress: "Wrote half of a.txt",
    });
    expect(second.prompt).toContain("## Answered questions");
    expect(second.prompt).toContain("- Upper or lower case? → Lower");
    expect(second.prompt).toContain(
      "What it said it had done: Wrote half of a.txt",
    );
    // Each answer is a decided decision of the phase, told in a line.
    const decided = loadDecisions(s.repo, s.key).filter(
      (d) => d.source === "P1 (implementer question)",
    );
    const own = { by: "conversation", behavior: true, instead: [] };
    expect(decided).toMatchObject([
      {
        state: "decided",
        question: answers[0].question,
        decision: "Lower",
        why: s.judge.why,
        own,
      },
      {
        state: "decided",
        question: answers[1].question,
        decision: "Spaces",
        why: s.judge.why,
        own,
      },
    ]);
    expect(
      s
        .notices()
        .filter((line) => /^D\d+ · P1( · changes behavior)?: /.test(line)),
    ).toEqual(
      decided.map(
        (d) =>
          `${d.id} · P1 · changes behavior: ${d.question} → ${d.decision} · ${s.judge.why}`,
      ),
    );
    expect(loadReport(s.repo, s.key).phases[0].decisions).toEqual(
      expect.arrayContaining(decided.map((d) => d.id)),
    );
    expect(journal(s, "answered").map((e) => e.data)).toEqual([
      { key: "P1", site: "implement", round: 0, stage: "implement", answers },
    ]);
    // The review and the fresh repair that follow are told the answers.
    expect(calls("code-review", "P1")[0].prompt).toContain(
      "- Tabs or spaces? → Spaces",
    );
    const [repair] = calls("repair", "P1");
    expect(repair.prompt).toContain("- Upper or lower case? → Lower");
    expect(repair.prompt).toContain("## Asking");
    expect(repair.prompt).not.toContain("An earlier turn of this stage");
    // A later phase is built under them as direction.
    expect(
      contextOf(calls("implement", "P2")[0]).spec.direction.map(
        (d: { text: string }) => d.text,
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Upper or lower case? → Lower"),
      ]),
    );
    expect(git(s.worktree, "show", `${s.state("P1")?.commit}:a.txt`)).toBe(
      "P1",
    );
  });

  it("finds the decision of a block that was cut off, though it is settled since", async () => {
    const { agent } = scripted({
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    const save = objectiveStore.saveDecision;
    const saving = vi.spyOn(objectiveStore, "saveDecision");
    s.judge.choose = answer((_title, ids) => {
      saving.mockImplementationOnce((...args) => {
        save(...args);
        throw new Error("gone");
      });
      return ids.find((id) => id === "aside");
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.reason).toContain("gone");
    saving.mockRestore();
    const raised = () =>
      loadDecisions(s.repo, s.key).filter((d) => d.answer !== undefined);
    const [open] = raised();
    expect(open).toMatchObject({ state: "open" });
    decide(s.repo, s.key, {
      id: open.id,
      state: "decided",
      decision: "Spaces",
    });
    // It ends where the ruling said, and says that nothing is left to settle.
    const again = await run(s, { until: "P1" });
    expect(again.outcome.reason).toContain(
      "What was open is settled: /obj start goes on with P1",
    );
    // The answer it has by now stays, beside where the work is.
    expect(raised()).toMatchObject([
      {
        ...{ id: open.id, state: "decided", decision: "Spaces" },
        question: expect.stringContaining(`refs/orca/${s.key}/P1`),
      },
    ]);
    expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
    expect(raised()).toHaveLength(1);
  });

  it("takes what the user changes in a decision while it builds: the phase goes on as it was, and the next is built by it", async () => {
    let turns = 0;
    const { agent, calls } = scripted({
      hook: (request, context) => {
        if (request.stage !== "implement" || itemOf(context) !== "P1")
          return undefined;
        writeA(request, "P1\n");
        if (turns++ === 0)
          return stageAnswer({
            status: "needs_input",
            questions: ["Tabs or spaces?"],
          });
        const [made] = loadDecisions(s.repo, s.key).filter((d) => d.own);
        decide(s.repo, s.key, {
          id: made.id,
          state: "decided",
          decision: "Tabs, as the user wants",
        });
        return stageAnswer({});
      },
    });
    const s = await setup(agent);
    s.judge.choose = async () => "Spaces";
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    const wanted = "Tabs or spaces? → Tabs, as the user wants";
    expect(calls("code-review", "P1")[0].prompt).not.toContain(wanted);
    expect(calls("implement", "P2")[0].prompt).toContain(wanted);
    expect(calls("verify")[0].prompt).toContain(wanted);
    // It is the user's by then.
    expect(lastWords(s).join("\n")).not.toContain("Decided for you");
  });

  it("has the implementer take the narrower reading when the conversation decides nothing", async () => {
    let turns = 0;
    const { agent, calls } = scripted({
      hook: (request, context) => {
        if (request.stage !== "implement" || itemOf(context) !== "P1")
          return undefined;
        writeA(request, "P1\n");
        // One that asks without a question is asked what it said.
        return stageAnswer(
          turns++ === 0
            ? { status: "needs_input", summary: "Tabs or spaces?" }
            : {},
        );
      },
    });
    const s = await setup(agent);
    s.judge.choose = async () => {
      throw new Error("its turn failed");
    };
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    const taken =
      "Take the narrower reading that still meets every requirement, and list it in `readings`.";
    expect(calls("implement", "P1")[1].prompt).toContain(
      `- Tabs or spaces? → ${taken}`,
    );
    expect(loadDecisions(s.repo, s.key).at(-1)).toMatchObject({
      question: "Tabs or spaces?",
      state: "decided",
      decision: taken,
      why: "By default, as Error: its turn failed: it is the smaller scope",
      own: { by: "default", behavior: false },
    });
  });

  it("asks again what had no answer when the build stopped, and takes, records and tells each answer once on a resume", async () => {
    let turns = 0;
    let loop: ActiveLoop | undefined;
    let stopped = false;
    const { agent, calls } = scripted({
      hook: (request, context) => {
        if (request.stage === "code-review" && !stopped) {
          stopped = true;
          loop?.stop("now");
          throw new Error("killed");
        }
        if (request.stage !== "implement" || itemOf(context) !== "P1")
          return undefined;
        if (turns++ === 0)
          return stageAnswer({
            summary: "Nothing yet",
            status: "needs_input",
            questions: ["Upper or lower case?", "Tabs or spaces?"],
          });
        writeA(request, "P1\n");
        return stageAnswer({});
      },
    });
    const s = await setup(agent);
    const start = async () => {
      loop = await s.executor.start(s.ctx, s.repo, s.key, { until: "P1" });
      return loop.done;
    };
    const answers = () =>
      journal(s, "decision-made").map(
        (e) => (e.data as { answer: string }).answer,
      );
    const decided = () =>
      loadDecisions(s.repo, s.key)
        .filter((d) => d.source === "P1 (implementer question)")
        .map((d) => d.decision);
    const told = () =>
      s
        .notices()
        .filter((line) => /^D\d+ · P1( · changes behavior)?: /.test(line));
    // The first is on record when Orca goes, and nothing came of it yet.
    s.judge.choose = async () => "Lower";
    const failing = vi
      .spyOn(objectiveStore, "saveDecision")
      .mockImplementationOnce(() => {
        throw new Error("no disk");
      });
    expect((await start()).reason).toContain("no disk");
    failing.mockRestore();
    expect([answers(), decided(), told()]).toEqual([["Lower"], [], []]);
    // It is taken from there. Then stopped while the second waits.
    const second = vi.fn(async () => {
      loop?.stop("now");
      return "too late";
    });
    s.judge.choose = second;
    await start();
    expect(s.state("P1")?.state).toBe("active");
    expect(second.mock.calls).toEqual([
      [expect.stringContaining("(2 of 2): Tabs or spaces?"), []],
    ]);
    expect([answers(), decided()]).toEqual([["Lower"], ["Lower"]]);
    // Only that is asked again; then stopped in the review that follows.
    const again = vi.fn(async () => "Spaces");
    s.judge.choose = again;
    await start();
    expect(again).toHaveBeenCalledOnce();
    expect((await start()).done).toEqual(["P1"]);
    expect(again).toHaveBeenCalledOnce();
    expect(calls("implement", "P1")).toHaveLength(2);
    expect(journal(s, "answered")).toHaveLength(1);
    expect(answers()).toEqual(["Lower", "Spaces"]);
    expect(decided()).toEqual(["Lower", "Spaces"]);
    expect(told()).toEqual([
      expect.stringContaining("Upper or lower case? → Lower"),
      expect.stringContaining("Tabs or spaces? → Spaces"),
    ]);
  });

  it("blocks the phase unasked when the implementer judges it unbuildable, on an open decision that says why", async () => {
    const { agent, calls } = scripted({
      hook: (request) =>
        request.stage === "implement" && contextOf(request).item.id === "P1"
          ? stageAnswer({
              summary: "a.txt is generated by the build and cannot be written.",
              status: "infeasible",
            })
          : undefined,
    });
    const s = await setup(agent);
    const { outcome } = await run(s);
    expect(s.judge.choose).not.toHaveBeenCalled();
    const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
    expect(open).toMatchObject({
      source: "P1 (infeasible)",
      question:
        "P1 cannot be built as planned: a.txt is generated by the build and cannot be written. How should it go on?",
      own: { by: "agent", about: "aside" },
    });
    expect(lastWords(s)[0]).toBe("Stopped: P1 set aside · Two files");
    expect(s.state("P1")).toMatchObject({
      state: "blocked",
      blockedOn: open?.id,
    });
    // Nothing unbuilt is reviewed or repaired, and it had no work to keep.
    expect(calls("code-review", "P1")).toHaveLength(0);
    expect(calls("repair")).toHaveLength(0);
    expect(git(s.worktree, "for-each-ref", `refs/orca/${s.key}`)).toBe("");
    expect(outcome.done).toEqual(["P2"]);
    expect(outcome.reason).toContain(`P1 is blocked on ${open?.id}: P1 cannot`);
  });

  it("has a repair's question decided and runs that repair again with the answer", async () => {
    let repairs = 0;
    const { agent, calls } = scripted({
      review: (_key, round) => (round === 0 ? [high()] : []),
      hook: (request) => {
        if (request.stage !== "repair") return undefined;
        if (repairs++ === 0)
          return stageAnswer({
            summary: "F1 has two fixes",
            declines: [],
            status: "needs_input",
            questions: ["Keep the id or the title in a.txt?"],
          });
        writeA(request, "P1 fixed\n");
        return stageAnswer({ summary: "Kept the id", declines: [] });
      },
    });
    const s = await setup(agent);
    const choose = vi.fn(async (_title: string) => "The id");
    s.judge.choose = choose;
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(choose).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "P1 · the repair asks: Keep the id or the title in a.txt?",
      ),
      [],
    );
    const [first, second] = calls("repair", "P1");
    expect(calls("repair", "P1")).toHaveLength(2);
    expect(contextOf(first).answers).toBeUndefined();
    expect(contextOf(second)).toMatchObject({
      review: contextOf(first).review,
      answers: [
        { question: "Keep the id or the title in a.txt?", answer: "The id" },
      ],
      progress: "F1 has two fixes",
    });
    expect(second.prompt).toContain("An earlier turn of this stage");
    expect(
      loadDecisions(s.repo, s.key).find(
        (d) => d.source === "P1 (repair question)",
      ),
    ).toMatchObject({ state: "decided", decision: "The id" });
    expect(git(s.worktree, "show", `${s.state("P1")?.commit}:a.txt`)).toBe(
      "P1 fixed",
    );
  });

  /** What the user, or an agent they asked, does in the worktree. */
  const onto = {
    rebase: (s: Setup) =>
      git(s.worktree, "-c", "rebase.autoStash=true", "rebase", "main"),
    merge: (s: Setup) => git(s.worktree, "merge", "--no-edit", "main"),
  };
  const trunk = (s: Setup, file: string) =>
    commitFile(s.bare.main, file, `${file}\n`);
  /** The base the latest attempt of `phase` froze. */
  const frozenBase = (s: Setup, phase: string) =>
    events(latestAttempt(s.repo, s.key, phase) as string).find(
      (e) => e.type === "base",
    )?.data;

  it.each(["rebase", "merge"] as const)(
    "goes on after a %s between phases, and accepts the new tip after one once all was accepted",
    async (how) => {
      const { agent, calls } = scripted();
      const s = await setup(agent);
      const stands = async () => {
        const { state, digest } = await objectiveDigest(exec, s.repo, s.key);
        return [state, digest.split("\n").at(-1)];
      };
      await run(s, { until: "P1" });
      const first = trunk(s, "t.txt");
      onto[how](s);
      const built = await run(s);
      expect(built.outcome).toMatchObject({
        done: ["P2"],
        reason: "Every phase is done and final acceptance passed",
      });
      expect(frozenBase(s, "P2")).toEqual({ commit: first });
      expect(await stands()).toEqual(["idle", "Deliverable: verified"]);
      await expect(run(s)).rejects.toThrow("nothing to run");

      trunk(s, "u.txt");
      onto[how](s);
      expect(await stands()).toEqual(["verify", "Deliverable: stale"]);
      const again = await run(s);
      expect(again.outcome).toMatchObject({
        done: [],
        reason: "Every phase is done and final acceptance passed",
      });
      expect(await stands()).toEqual(["idle", "Deliverable: verified"]);
      expect(calls("verify")).toHaveLength(2);
      // No phase was built twice, whatever id its commit has now.
      expect(calls("implement")).toHaveLength(2);
    },
  );

  it("does not accept again what has landed", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    await run(s);
    git(s.bare.main, "merge", "--no-ff", "--no-edit", "feature/two-files");
    trunk(s, "t.txt");
    onto.merge(s);
    const { state, digest } = await objectiveDigest(exec, s.repo, s.key);
    expect(state).toBe("landed");
    expect(digest).toMatch(/Final acceptance: passed on [a-f0-9]{7}$/m);
    await expect(run(s)).rejects.toThrow("nothing to run");
    expect(calls("verify")).toHaveLength(1);
  });

  it("does not blame the objective for a check that is red on its new base alone", async () => {
    const { agent, calls } = scripted({ hook: idleRepair(AT_BASE) });
    const s = await setup(agent, { lint: "! test -f t.txt" });
    s.judge.choose = answer((_title, ids) =>
      ids.find((id) => id === "baseline"),
    );
    s.judge.why = "The trunk broke it";
    await run(s, { until: "P1" });
    trunk(s, "t.txt");
    onto.rebase(s);
    const { outcome } = await run(s);
    expect(outcome).toMatchObject({
      done: ["P2"],
      reason: "Every phase is done and final acceptance passed",
    });
    expect(contextOf(calls("verify")[0]).accepted).toMatchObject([
      { check: "lint" },
    ]);
    // It failed as it was accepted to, so it was not run once more.
    const final = path.join(loopDir(s.repo, s.key), "final");
    expect(
      fs
        .readdirSync(final)
        .flatMap((name) => events(path.join(final, name)))
        .flatMap((e) => (e.type === "final-again" ? [e.data] : [])),
    ).toEqual([{ ids: [] }]);
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "verified",
    });
  });

  it("proves an accepted baseline against the new base, where a failure may be the objective's", async () => {
    const { agent, calls } = scripted({ hook: idleRepair(AT_BASE) });
    // Red at first; the trunk repairs it, and P2 breaks it.
    const s = await setup(agent, {
      lint: "test -f t.txt && ! test -f b.txt",
    });
    s.judge.choose = answer(
      (_title, ids) =>
        ids.find((id) => id === "baseline") ?? ids.find((id) => id === "aside"),
    );
    s.judge.why = "The existing failure";
    await run(s, { until: "P1" });
    expect(loadRecords(s.repo, s.key).baseline).toHaveLength(1);
    trunk(s, "t.txt");
    onto.rebase(s);
    await run(s);
    expect(calls("repair", "P2")).toHaveLength(1);
    expect(s.state("P2")?.state).toBe("blocked");
  });

  it("excuses nothing once the base is gone, an accepted baseline neither, and says why", async () => {
    const { agent, calls } = scripted({ hook: idleRepair(AT_BASE) });
    const s = await setup(agent, { lint: "false" });
    const asked: string[] = [];
    s.judge.choose = answer((title, ids) => {
      asked.push(title);
      return (
        ids.find((id) => id === "baseline") ?? ids.find((id) => id === "carry")
      );
    });
    s.judge.why = "The existing failure";
    await run(s, { until: "P1" });
    expect(loadRecords(s.repo, s.key).baseline).toHaveLength(1);
    git(s.bare.commonDir, "update-ref", "-d", "refs/heads/main");
    const why =
      "no baseline could be compared: git finds no main to compare with";
    // The user may still let it pass, for the phase alone.
    expect((await run(s, { until: "P2" })).outcome).toMatchObject({
      done: ["P2"],
      reason: expect.stringContaining(`check lint; ${why}`),
    });
    expect(calls("repair", "P2")).toHaveLength(1);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain(why);
    expect(frozenBase(s, "P2")).toEqual({
      none: "git finds no main to compare with",
    });
  });

  it("freezes the base of a final acceptance before its checks run", async () => {
    const { agent } = scripted();
    const s = await setup(agent, {
      e2e: `grep -q '"type":"base"' ../.orca/pi/objectives/*/loop/final/*/events.jsonl`,
    });
    expect((await run(s)).outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    // What is saved cannot follow the branch, so it names the commit.
    git(s.worktree, "commit", "--amend", "-m", "feat: reworded");
    const { commit } = s.state("P2") ?? {};
    updateObjective(s.repo, s.key, { title: "Renamed" });
    expect(
      fs.readFileSync(
        path.join(objectiveDir(s.repo, s.key), "report.md"),
        "utf8",
      ),
    ).toContain(
      `Deliverable \`feature/two-files\`: verified on ${commit?.slice(0, 7)}\n`,
    );
  });

  it("takes no merge for the commit of an interrupted phase, though it begins at the same one", async () => {
    let loop: ActiveLoop | undefined;
    const { agent } = scripted({
      hook: (request) => {
        if (request.stage !== "repair") return;
        loop?.stop("now");
        throw new Error("killed");
      },
    });
    const s = await setup(agent);
    const hook = path.join(s.bare.commonDir, "hooks", "pre-commit");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    // Reviewed and accepted, then refused by the hook.
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    fs.rmSync(hook);
    expect(
      events(latestAttempt(s.repo, s.key, "P1") as string).some(
        (e) => e.type === "review-accepted",
      ),
    ).toBe(true);
    const began = git(s.worktree, "rev-parse", "HEAD");
    trunk(s, "t.txt");
    git(s.worktree, "stash", "-u");
    git(s.worktree, "merge", "--no-ff", "--no-edit", "main");
    expect(git(s.worktree, "rev-parse", "HEAD^")).toBe(began);
    expect(await refusal(s)).toContain(` reset --hard ${began}`);
  });

  it("starts nothing once what it rests on changed while the models were checked", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    const starts = () =>
      journalEvents(s.repo, s.key).filter((e) => e.type === "executor-started")
        .length;
    const refused = async (change: () => void) => {
      const before = starts();
      const racing = new LoopExecutor(s.pi, {
        agent: scriptRunner(agent),
        preflight: async () => change(),
      });
      await expect(racing.start(s.ctx, s.repo, s.key)).rejects.toThrow(
        MEANWHILE,
      );
      expect(starts()).toBe(before);
      expect(fs.existsSync(executorLock(s.repo, s.key))).toBe(false);
    };
    const { design } = loadRecords(s.repo, s.key).objective;
    await refused(() =>
      updateObjective(s.repo, s.key, {
        design: design.map((g) => ({ ...g, text: `${g.text}, signed` })),
      }),
    );
    updateObjective(s.repo, s.key, { design });
    const file = checksFile(s.repo.root);
    const checks = fs.readFileSync(file, "utf8");
    await refused(() =>
      fs.writeFileSync(file, checks.replace('"timeout":60', '"timeout":61')),
    );
    fs.writeFileSync(file, checks);
    expect(calls("implement")).toHaveLength(0);
    expect((await run(s)).outcome.done).toEqual(["P1", "P2"]);
    // Final acceptance is due only while the branch is on another commit.
    git(s.worktree, "commit", "--allow-empty", "-m", "chore: more");
    await refused(() => git(s.worktree, "reset", "--hard", "HEAD^"));
    expect(calls("verify")).toHaveLength(1);
  });

  it("holds no lock when the start cannot be recorded", async () => {
    const s = await setup(scripted().agent);
    const spy = vi
      .spyOn(objectiveStore, "journal")
      .mockImplementationOnce(() => {
        throw new Error("disk full");
      });
    try {
      expect(await refusal(s)).toBe("disk full");
    } finally {
      spy.mockRestore();
    }
    expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
  });

  it("takes no refused commit for the phase's own when the user makes it", async () => {
    let loop: ActiveLoop | undefined;
    const { agent } = scripted({
      hook: (request) => {
        if (request.stage !== "repair" || !loop) return;
        loop.stop("now");
        loop = undefined;
        throw new Error("killed");
      },
    });
    const s = await setup(agent);
    const hook = path.join(s.bare.commonDir, "hooks", "pre-commit");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    fs.rmSync(hook);
    const began = git(s.worktree, "rev-parse", "HEAD");
    git(s.worktree, "commit", "-m", "feat: mine");
    expect(await refusal(s)).toContain(` reset --hard ${began}`);
  });

  it("goes on from the phase's own commit alone once that is journaled, or from all of it staged, until that is refused", async () => {
    let loop: ActiveLoop | undefined;
    const { agent, calls } = scripted({
      hook: (request) => {
        if (request.stage !== "repair" || !loop) return;
        fs.writeFileSync(path.join(s.worktree, "a.txt"), "half\n");
        loop.stop("now");
        loop = undefined;
        throw new Error("killed");
      },
    });
    const s = await setup(agent);
    // Pi dies between the commit and the phase's end in the plan.
    const update = objectiveStore.updatePhase;
    const spy = vi
      .spyOn(objectiveStore, "updatePhase")
      .mockImplementation((repo, key, id, change) => {
        if (change.state === "done") throw new Error("crashed");
        return update(repo, key, id, change);
      });
    try {
      expect((await run(s)).outcome.reason).toBe("crashed");
    } finally {
      spy.mockRestore();
    }
    const commit = git(s.worktree, "rev-parse", "HEAD");
    git(s.worktree, "reset", "--hard", "HEAD^");
    expect(await refusal(s)).toContain(` reset --hard ${commit}`);
    git(s.worktree, "reset", "--hard", commit);
    git(s.worktree, "reset", "--soft", "HEAD^");
    // Made again, it is refused, and its repair is cut off.
    const hook = path.join(s.bare.commonDir, "hooks", "pre-commit");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    fs.rmSync(hook);
    expect(
      events(latestAttempt(s.repo, s.key, "P1") as string).some(
        (e) => e.type === "commit-refused",
      ),
    ).toBe(true);
    expect((await run(s)).outcome.done).toEqual(["P1", "P2"]);
    expect(calls("implement", "P1")).toHaveLength(1);
  });

  it("says that the worktree is on another branch, and never to reset that one, whenever it was put there", async () => {
    let loop: ActiveLoop | undefined;
    const { agent } = scripted({
      hook: (request) => {
        if (request.stage !== "code-review" || !loop) return;
        loop.stop("now");
        loop = undefined;
        throw new Error("killed");
      },
    });
    const s = await setup(agent);
    const branch = git(s.worktree, "symbolic-ref", "--short", "HEAD");
    const why = `The objective worktree ${s.worktree} is not on ${branch}: finish a rebase that is under way there, or check it out`;
    let at = 1;
    let checked = 0;
    const racing = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight: async () => {
        if (++checked === at) git(s.worktree, "checkout", "-q", "-B", "other");
      },
    });
    const back = () => git(s.worktree, "checkout", "-q", branch);
    // At the same commit.
    expect(await refusal(s, {}, racing)).toBe(why);
    back();
    // As the loop checks the models of the phase it starts.
    [at, checked] = [2, 0];
    const late = await racing.start(s.ctx, s.repo, s.key);
    expect((await late.done).reason).toBe(why);
    expect(s.state("P1")?.state).toBe("pending");
    back();
    // Under a phase in progress, at another commit.
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    expect(s.state("P1")?.state).toBe("active");
    const elsewhere = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight: async () => {
        git(s.worktree, "checkout", "-q", "-B", "other");
        git(s.worktree, "commit", "--allow-empty", "-m", "theirs");
      },
    });
    expect(await refusal(s, {}, elsewhere)).toBe(why);
  });

  it("credits a phase that changes nothing though the finished one has another commit now", async () => {
    const { agent, calls } = scripted({
      hook: (request, context) => {
        if (request.stage === "implement" && itemOf(context) === "P1")
          fs.writeFileSync(
            path.join(String(request.options.cwd), "b.txt"),
            "P2\n",
          );
      },
    });
    const s = await setup(agent);
    await run(s, { until: "P1" });
    trunk(s, "t.txt");
    onto.rebase(s);
    expect((await run(s)).outcome.done).toEqual(["P2"]);
    expect(calls("repair")).toHaveLength(0);
    expect(s.state("P2")?.commit).toBe(git(s.worktree, "rev-parse", "HEAD"));
  });

  it("puts no decision into the commit before a phase that changed nothing", async () => {
    const { agent } = scripted({
      hook: (request, context) => {
        if (request.stage !== "implement") return undefined;
        const cwd = String(request.options.cwd);
        if (itemOf(context) === "P1") {
          fs.writeFileSync(path.join(cwd, "b.txt"), "P2\n");
          return undefined;
        }
        return stageAnswer({
          readings: [{ question: "A newline?", reading: "One is there" }],
        });
      },
    });
    const s = await setup(agent);
    expect((await run(s)).outcome.done).toEqual(["P1", "P2"]);
    expect(s.state("P2")?.commit).toBe(s.state("P1")?.commit);
    const [reading] = loadDecisions(s.repo, s.key).filter((d) => d.own);
    expect(reading.question).toBe("A newline?");
    expect(reading.own?.commit).toBeUndefined();
  });

  it("says its last word before another build may begin", async () => {
    const { agent } = scripted();
    const s = await setup(agent);
    const append = s.pi.appendEntry.getMockImplementation();
    const held: boolean[] = [];
    s.pi.appendEntry.mockImplementation((...args) => {
      if ((args[1] as { text: string }).text.includes(" · Two files\n"))
        held.push(fs.existsSync(executorLock(s.repo, s.key)));
      return append?.(...args);
    });
    await run(s, { until: "P1" });
    expect(held).toEqual([true]);
  });

  it("tells what it decided in the next build's message when its own never reached the chat", async () => {
    const { agent } = scripted({
      review: (key) => (key === "P1" ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "commit"));
    // Its session ends as it does.
    const ending = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight: async () => {},
      decisions: s.decisions,
      live: () => false,
    });
    const loop = await ending.start(s.ctx, s.repo, s.key, { until: "P1" });
    expect((await loop.done).done).toEqual(["P1"]);
    expect(lastWords(s)).toEqual([""]);
    await run(s);
    expect(lastWords(s)[0]).toBe(
      "Finished, not verified: 1 finding left open · Two files",
    );
    expect(lastWords(s)).toContain("Decided for you: 1");
    expect(lastWords(s).join("\n")).not.toContain("earlier builds");
  });

  it("does not resume a phase on another commit, keeps its work, and says how to go on", async () => {
    let loop: ActiveLoop | undefined;
    const { agent, calls } = scripted({
      hook: (request) => {
        if (request.stage !== "code-review" || !loop) return;
        loop.stop("now");
        loop = undefined;
        throw new Error("killed");
      },
    });
    const s = await setup(agent);
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    const began = git(s.worktree, "rev-parse", "HEAD");
    trunk(s, "t.txt");
    onto.rebase(s);
    const refused = await refusal(s, { resume: true });
    expect(refused).toContain(
      "P1 cannot resume: feature/two-files is no longer on",
    );
    expect(fs.readFileSync(path.join(s.worktree, "a.txt"), "utf8")).toBe(
      "P1\n",
    );
    // Its commands stand on lines of their own, each naming the worktree.
    const said = (refused ?? "")
      .split("\n")
      .filter((line) => line.startsWith("  git -C "));
    expect(
      said.map((line) => line.trim().split(" ").slice(3).join(" ")),
    ).toEqual(["stash -u", `reset --hard ${began}`, "stash pop --index"]);
    expect(said.every((line) => line.includes(s.worktree))).toBe(true);
    expect(refused).toContain(
      `Nothing was changed, and the uncommitted work is still in ${s.worktree}.`,
    );
    const back = () => {
      for (const line of said)
        git(s.worktree, ...line.trim().split(" ").slice(3));
    };
    back();
    // Moved once the start was answered, it ends the build with the same words.
    const starts = () =>
      journalEvents(s.repo, s.key).filter((e) => e.type === "executor-started")
        .length;
    const before = starts();
    let moved = false;
    const racing = new LoopExecutor(
      {
        ...s.pi,
        exec: (...args) => {
          if (!moved && starts() > before) {
            moved = true;
            onto.rebase(s);
          }
          return s.pi.exec(...args);
        },
      },
      { agent: scriptRunner(agent), preflight: async () => {} },
    );
    const late = await racing.start(s.ctx, s.repo, s.key);
    expect(await late.done).toEqual({
      done: [],
      level: "warning",
      reason: refused,
      ended: { says: "Stopped in P1", level: "warning" },
      noticed: true,
    });
    back();
    expect((await run(s)).outcome.done).toEqual(["P1", "P2"]);
    expect(calls("implement", "P1")).toHaveLength(1);
  });

  it("says how to go on when an agent committed its work, and keeps that work", async () => {
    let commits = true;
    const { agent, calls } = scripted({
      hook: (request, context) => {
        if (request.stage !== "implement" || itemOf(context) !== "P1") return;
        if (!commits) return;
        commits = false;
        // The implementation itself, and a file of its own beside it.
        const cwd = String(request.options.cwd);
        fs.writeFileSync(path.join(cwd, "a.txt"), "P1\n");
        git(cwd, "add", "-A");
        git(cwd, "commit", "-m", "the agent's own");
        fs.writeFileSync(path.join(cwd, "a.txt"), "P1\n");
        git(cwd, "commit", "--allow-empty", "-m", "and another");
      },
    });
    const s = await setup(agent);
    const began = git(s.worktree, "rev-parse", "HEAD");
    const { outcome } = await run(s);
    expect(outcome.level).toBe("error");
    // The way that keeps what the agent committed, with the worktree it is
    // for, and early: what is told of the build elsewhere is cut at the end.
    // A start knows no more than that the branch moved.
    const keep = `git -C ${s.worktree} reset --soft ${began}`;
    expect(outcome.reason).toBe(
      `P1 stopped: manual recovery required: Agent changed HEAD before review. feature/two-files is 2 commits past ${began.slice(0, 7)}, where P1 began. If they are an agent's work on P1, keep it: ${keep}, then /obj start. If not, /obj start says how to put the branch back`,
    );
    expect(
      journalEvents(s.repo, s.key).findLast(
        (e) => e.type === "executor-stopped",
      )?.data,
    ).toMatchObject({
      reason: expect.stringContaining(`${keep}, then /obj start`),
    });
    expect(await refusal(s, { resume: true })).toContain(
      ` reset --hard ${began}`,
    );
    // As given, from any other directory.
    git(os.tmpdir(), ...keep.split(" ").slice(1));
    expect((await run(s)).outcome.done).toEqual(["P1", "P2"]);
    // What the agent wrote is what was reviewed and committed: nobody wrote it again.
    expect(calls("implement", "P1")).toHaveLength(1);
    expect(calls("repair")).toHaveLength(0);
    expect(git(s.worktree, "show", "HEAD~1:a.txt")).toBe("P1");
  });

  it("promises no resume either when a build is stopped at once in a writer that moved the branch", async () => {
    let loop: ActiveLoop | undefined;
    const { agent } = scripted({
      hook: (request, context) => {
        if (request.stage !== "implement" || itemOf(context) !== "P1") return;
        if (!loop) return;
        const cwd = String(request.options.cwd);
        fs.writeFileSync(path.join(cwd, "a.txt"), "half\n");
        git(cwd, "add", "-A");
        git(cwd, "commit", "-m", "the agent's own");
        loop.stop("now");
        loop = undefined;
        throw new Error("killed");
      },
    });
    const s = await setup(agent);
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    const outcome = await loop.done;
    expect(outcome.reason).toMatch(
      /^Stopped now\. feature\/two-files moved while a writer of P1 was cut off, .*: P1 cannot go on from here\. Nothing was changed$/,
    );
    expect(await refusal(s, { resume: true })).toContain(
      "P1 cannot resume: feature/two-files is no longer on",
    );
  });

  it("promises no resume when the branch moved under a writer that was cut off", async () => {
    let turn = 0;
    const { agent } = scripted({
      hook: (request, context) => {
        if (request.stage !== "implement" || itemOf(context) !== "P1") return;
        if (turn++) return;
        const cwd = String(request.options.cwd);
        fs.writeFileSync(path.join(cwd, "a.txt"), "half\n");
        git(cwd, "add", "-A");
        git(cwd, "commit", "-m", "the agent's own");
        throw new Error("cut off");
      },
    });
    const s = await setup(agent);
    const began = git(s.worktree, "rev-parse", "HEAD");
    const { outcome } = await run(s);
    expect(outcome.level).toBe("error");
    expect(outcome.reason).toMatch(
      /^P1 stopped: .*feature\/two-files moved while a writer of P1 was cut off, .*: P1 cannot go on from here\. Nothing was changed$/,
    );
    expect(outcome.reason).not.toMatch(/resumes it|git reset/);
    // As it says: neither as it is, nor put back.
    expect(await refusal(s, { resume: true })).toContain(
      "P1 cannot resume: feature/two-files is no longer on",
    );
    git(s.worktree, "reset", "--soft", began);
    expect(await refusal(s, { resume: true })).toContain(
      "Edits changed after the interrupted writer",
    );
  });

  it("says what a start would when the branch was moved otherwise under a build", async () => {
    let moves = true;
    const { agent } = scripted({
      hook: (request, context) => {
        if (request.stage !== "implement" || itemOf(context) !== "P1") return;
        if (!moves) return;
        moves = false;
        // Not on top of where it began: a commit of the trunk's history.
        const cwd = String(request.options.cwd);
        git(cwd, "reset", "--hard", "HEAD~1");
      },
    });
    const s = await setup(agent);
    commitFile(s.worktree, "own.txt", "own\n");
    const began = git(s.worktree, "rev-parse", "HEAD");
    const { outcome } = await run(s);
    const refused = await refusal(s, { resume: true });
    expect(refused).toContain(` reset --hard ${began}`);
    expect(outcome).toMatchObject({
      done: [],
      level: "error",
      reason: `P1 stopped: manual recovery required: Agent changed HEAD before review. ${refused}`,
    });
    expect(outcome.reason).not.toContain("resumes it");
  });

  it("starts nothing in a worktree that got changes while the models were checked, and stops at those of a later moment", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    const stray = path.join(s.worktree, "stray.txt");
    const write = () => fs.writeFileSync(stray, "stray\n");
    const deps = { agent: scriptRunner(agent) };
    const racing = new LoopExecutor(s.pi, {
      ...deps,
      preflight: async () => write(),
    });
    const refused = (what: string) =>
      `The objective worktree has uncommitted changes (stray.txt): commit or discard them before ${what} starts`;
    expect(await refusal(s, {}, racing)).toBe(refused("P1"));
    fs.rmSync(stray);
    const adHoc = {
      title: "Add notes",
      goal: "notes.txt exists",
      design: [],
      acceptance: [{ id: "N1", command: "true", args: [], timeout: 10000 }],
    };
    expect(await refusal(s, { adHoc }, racing)).toBe(
      refused("the ad-hoc phase"),
    );
    fs.rmSync(stray);
    // As the chat hears that a phase is done.
    const append = s.pi.appendEntry.getMockImplementation();
    s.pi.appendEntry.mockImplementation((...args) => {
      if (s.state("P1")?.state === "done") write();
      return append?.(...args);
    });
    const first = await run(s);
    expect(first.outcome).toEqual({
      done: ["P1"],
      level: "warning",
      reason: refused("P2"),
      ended: { says: "Stopped before P2", level: "warning" },
      noticed: true,
    });
    fs.rmSync(stray);
    const second = await run(s);
    expect(second.outcome).toMatchObject({ done: ["P2"], level: "warning" });
    expect(second.outcome.reason).toMatch(/\(stray\.txt\): final acceptance/);
    expect(calls("verify")).toHaveLength(0);
    expect(await refusal(s)).toBe(second.outcome.reason);
  });

  it("goes on with a phase that was set aside on the branch as it is by then", async () => {
    const { agent, calls } = scripted({
      review: (_key, n) => (n < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "aside"));
    await run(s, { until: "P1" });
    const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
    if (!open) throw new Error("missing block");
    saveDecision(s.repo, s.key, { ...open, state: "decided", decision: "Go" });
    trunk(s, "t.txt");
    onto.rebase(s);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(calls("implement", "P1")[1].prompt).toContain(
      "is back in the worktree",
    );
    expect(git(s.worktree, "show", "--format=", "--name-only")).toBe("a.txt");
    expect(fs.existsSync(path.join(s.worktree, "t.txt"))).toBe(true);
  });

  it("refuses without checks.json, a usable worktree, or the executor lock", async () => {
    const { agent } = scripted();
    const s = await setup(agent, { checks: false });
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      /This repository has no checks yet.*\/health setup/,
    );
    fs.writeFileSync(checksFile(s.repo.root), JSON.stringify(CHECKS));
    fs.writeFileSync(path.join(s.worktree, "stray.txt"), "stray\n");
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "uncommitted changes (stray.txt): commit or discard them before P1 starts",
    );
    fs.rmSync(path.join(s.worktree, "stray.txt"));
    const held = acquireOwnership(executorLock(s.repo, s.key));
    try {
      await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
        "Another executor is running",
      );
    } finally {
      held.release();
    }
    git(s.worktree, "checkout", "-q", "--detach");
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "is not on feature/two-files",
    );
    // Nothing started: no phase changed and no executor was journaled.
    expect(s.plan()?.phases.every((p) => p.state === "pending")).toBe(true);
    expect(
      journalEvents(s.repo, s.key).some((e) => e.type === "executor-started"),
    ).toBe(false);
  });
});

describe("a repository check that changed since the plan", () => {
  it("asks for a new plan where one can follow it, and not for what a new plan keeps", async () => {
    const s = await setup(scripted().agent);
    const now = (id: string) =>
      fs.writeFileSync(
        checksFile(s.repo.root),
        JSON.stringify({
          ...CHECKS,
          checks: [
            ...CHECKS.checks,
            { id, run: "test -s x", timeout: 60, gate: "phase" },
          ],
        }),
      );
    const refused = () =>
      s.executor.start(s.ctx, s.repo, s.key).then(
        () => undefined,
        (error) => error,
      );
    now("A2");
    const stale = await refused();
    expect(stale).toBeInstanceOf(NeedsPlan);
    expect(stale.why).toContain("Check A2 is test -s x");
    // A phase in progress is carried into any plan, and so is one that is done.
    updatePhase(s.repo, s.key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    now("A1");
    for (const state of ["active", "done"] as const) {
      if (state === "done")
        updatePhase(s.repo, s.key, "P1", {
          state,
          commit: git(s.worktree, "rev-parse", "HEAD"),
        });
      const kept = await refused();
      expect(kept).not.toBeInstanceOf(NeedsPlan);
      expect(kept.message).toContain("give one of them another id");
    }
  });
});

describe("final checks that say what they read", () => {
  /** A final check that writes its id to `log` as it runs. */
  const logged = (log: string, id: string, paths?: string[], more = "") => ({
    id,
    run: `echo ${id} >> '${log}'${more}`,
    timeout: 60,
    gate: "final",
    ...(paths ? { paths } : {}),
  });
  const logFile = () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orca-ran-"));
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const log = path.join(directory, "ran");
    return {
      log,
      /** What ran since the last look. */
      ran: () => {
        const lines = fs.existsSync(log)
          ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
          : [];
        fs.rmSync(log, { force: true });
        return lines;
      },
    };
  };
  const verified = (calls: (stage: string) => StageScriptRequest[]) =>
    contextOf(calls("verify").at(-1) as StageScriptRequest) as {
      checks: { id: string }[];
      notRun?: { id: string; why: string }[];
    };
  const attempts = (s: Setup) => {
    const root = path.join(loopDir(s.repo, s.key), "final");
    return fs.readdirSync(root).map((name) => path.join(root, name));
  };
  const of = (directory: string, type: string) =>
    events(directory).flatMap((e) => (e.type === type ? [e.data] : []));
  const again = (s: Setup) => run(s, { finalOnly: true, resume: true });
  const commit = (s: Setup, file: string, content: string) => {
    fs.writeFileSync(path.join(s.worktree, file), content);
    git(s.worktree, "add", file);
    git(s.worktree, "commit", "-m", `chore: ${file}`);
    return git(s.worktree, "rev-parse", "HEAD");
  };

  it("passes where a plan ended every other check and what the last one reads is unchanged", async () => {
    const run1 = "test -f README.md";
    const docs = (id: string) => ({
      id,
      command: "bash",
      args: ["-c", run1],
      timeout: 60000,
    });
    const s = await setup(scripted().agent, {
      plan: false,
      final: [
        {
          id: "docs",
          run: run1,
          timeout: 60,
          gate: "final",
          paths: ["README.md"],
        },
      ],
    });
    const planned = {
      ...draft([
        phase(1, { design: ["G7"], acceptance: [docs("A1")] }),
        phase(2, {
          acceptance: [docs("A2")],
          retires: [
            { check: "lint", why: "It goes", ran: ["bash", "-c", "test -d ."] },
          ],
        }),
      ]),
      finalAcceptance: [docs("whole")],
    };
    installPlan(s.repo, s.key, saveProposal(s.repo, s.key, planned).number);
    const { outcome } = await run(s);
    expect(outcome.reason).toMatch(
      /^Every phase is done and final acceptance passed\. Not run: docs/,
    );
  });

  it("leaves out only a check whose inputs are those of the base or of an earlier pass, and never says it passed", async () => {
    const { log, ran } = logFile();
    const { agent, calls } = scripted();
    const final = [
      // The objective writes a.txt, which its base does not hold.
      logged(log, "e2e", ["a.txt"], '; echo out > "$ORCA_OUTPUT_DIR/out.txt"'),
      logged(log, "docs", ["README.md"]),
      // A path that no commit holds.
      logged(log, "gone", ["nowhere"]),
      // No paths, and a name that every object has.
      logged(log, "constructor"),
    ];
    const s = await setup(agent, { final });
    const base = git(s.worktree, "merge-base", "main", "HEAD").slice(0, 12);
    const docs = `docs (nothing it reads changed since the base ${base})`;

    const first = (await run(s)).outcome;
    const tip = git(s.worktree, "rev-parse", "HEAD");
    expect(first.reason).toBe(
      `Every phase is done and final acceptance passed. Not run: ${docs}`,
    );
    expect(first.ended).toEqual({
      says: "Finished, 1 check not run",
      level: "success",
    });
    expect(ran()).toEqual(["e2e", "gone", "constructor"]);
    // The results, the verifier and the report have one list.
    const notRun = [
      { id: "docs", why: `nothing it reads changed since the base ${base}` },
    ];
    expect(verified(calls).checks.map((c) => c.id)).toEqual([
      "lint",
      "e2e",
      "gone",
      "constructor",
      "A1",
      "A2",
      "final",
    ]);
    expect(verified(calls).notRun).toEqual(notRun);
    // With the verdict it stands beside, in one record.
    expect(
      journalEvents(s.repo, s.key).findLast(
        (e) => e.type === "final-acceptance",
      )?.data,
    ).toMatchObject({ commit: tip, passed: true, notRun });
    const read = () =>
      fs.readFileSync(
        path.join(objectiveDir(s.repo, s.key), "report.md"),
        "utf8",
      );
    const report = read();
    expect(report).toContain("[e2e output]");
    expect(report).toContain(
      `Final acceptance: passed on ${tip.slice(0, 7)}\n\nNot run: ${docs}\n`,
    );
    expect(report).toContain("The last build: Finished, 1 check not run");
    expect(lastWords(s)).toEqual(
      expect.arrayContaining([
        "Finished, 1 check not run · Two files",
        `Not run: ${docs}`,
      ]),
    );
    expect((await objectiveDigest(exec, s.repo, s.key)).digest).toContain(
      `Final acceptance: passed on ${tip.slice(0, 7)}\nNot run: ${docs}\n`,
    );
    const [attempt] = attempts(s);
    expect(of(attempt, "final-inputs")).toEqual([
      {
        inputs: {
          e2e: expect.stringMatching(/^[0-9a-f]{64}$/),
          docs: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
        notRun,
        red: [],
      },
    ]);
    expect(of(attempt, "final-green")).toEqual([
      {
        commit: tip,
        checks: [
          {
            id: "e2e",
            line: expect.stringContaining("echo e2e"),
            inputs: expect.any(String),
          },
        ],
      },
    ]);

    // Another tip that leaves a.txt alone: e2e was green on what it reads.
    commit(s, "notes.txt", "later\n");
    const e2e = `e2e (passed at ${tip.slice(0, 12)} on the same inputs)`;
    expect((await again(s)).outcome.reason).toBe(
      `Every phase is done and final acceptance passed. Not run: ${e2e}, ${docs}`,
    );
    expect(ran()).toEqual(["gone", "constructor"]);
    expect(verified(calls).checks.map((c) => c.id)).not.toContain("e2e");
    // What its earlier run wrote is not shown beside "Not run".
    expect(read()).toContain(`Not run: ${e2e}, ${docs}`);
    expect(read()).not.toContain("[e2e output]");

    // What it reads changed.
    commit(s, "a.txt", "P1\nmore\n");
    expect((await again(s)).outcome.reason).toBe(
      `Every phase is done and final acceptance passed. Not run: ${docs}`,
    );
    expect(ran()).toEqual(["e2e", "gone", "constructor"]);

    // Cut off right after what e2e wrote was journaled, before any verdict:
    // the one before still leaves e2e out, and the resume journals no second.
    const journalFile = path.join(objectiveDir(s.repo, s.key), "journal.jsonl");
    const lines = fs.readFileSync(journalFile, "utf8").trimEnd().split("\n");
    const cut = lines.findLastIndex((l) => l.includes('"check-output"'));
    expect(lines[cut]).toContain('"check":"e2e"');
    fs.writeFileSync(journalFile, `${lines.slice(0, cut + 1).join("\n")}\n`);
    const { directory } = JSON.parse(lines[cut]).data;
    const unsettled = path.join(
      attempts(s).find((a) =>
        path.resolve(objectiveDir(s.repo, s.key), directory).startsWith(a),
      ) as string,
      "events.jsonl",
    );
    fs.writeFileSync(
      unsettled,
      fs
        .readFileSync(unsettled, "utf8")
        .split("\n")
        .filter((l) => !l.includes('"final-concluded"'))
        .join("\n"),
    );
    await again(s);
    expect(
      journalEvents(s.repo, s.key).filter(
        (e) =>
          e.type === "check-output" &&
          (e.data as { directory: string }).directory === directory,
      ),
    ).toHaveLength(1);
    expect(read()).toContain(`[e2e output](<${directory}>)`);
    ran();

    // The same inputs again, under another command line: no pass of that one.
    fs.writeFileSync(
      checksFile(s.repo.root),
      JSON.stringify({
        ...CHECKS,
        checks: [
          CHECKS.checks[0],
          logged(log, "e2e", ["a.txt"], "; true"),
          ...final.slice(1),
        ],
      }),
    );
    commit(s, "notes.txt", "later still\n");
    expect((await again(s)).outcome.reason).toBe(
      `Every phase is done and final acceptance passed. Not run: ${docs}`,
    );
    expect(ran()).toEqual(["e2e", "gone", "constructor"]);
  });

  const interrupted = (final: object[]) => interruptedVerification({ final });
  const rewrite = (s: Setup, final: object[]) =>
    fs.writeFileSync(
      checksFile(s.repo.root),
      JSON.stringify({ ...CHECKS, checks: [CHECKS.checks[0], ...final] }),
    );

  it("replays what an interrupted acceptance decided, whatever the checks say since", async () => {
    const { log, ran } = logFile();
    const { s, calls } = await interrupted([
      logged(log, "docs", ["README.md"]),
    ]);
    expect(ran()).toEqual([]);
    const [attempt] = attempts(s);
    const decided = of(attempt, "final-inputs");
    // Decided anew, it would run: the objective wrote a.txt.
    rewrite(s, [logged(log, "docs", ["a.txt"])]);
    const { reason } = (await run(s, { resume: true })).outcome;
    expect(reason).toMatch(
      /passed\. Not run: docs \(nothing it reads changed since/,
    );
    expect(attempts(s)).toEqual([attempt]);
    expect(ran()).toEqual([]);
    expect(of(attempt, "final-inputs")).toEqual(decided);
    expect(of(attempt, "final-green")).toHaveLength(1);
    expect(verified(calls).notRun).toHaveLength(1);
  });

  it("runs every check of an acceptance that began without paths", async () => {
    const { log, ran } = logFile();
    const { s, calls } = await interrupted([logged(log, "docs")]);
    expect(ran()).toEqual(["docs"]);
    const [attempt] = attempts(s);
    expect(
      JSON.parse(fs.readFileSync(path.join(attempt, "contract.json"), "utf8")),
    ).not.toHaveProperty("paths");
    rewrite(s, [logged(log, "docs", ["README.md"])]);
    expect((await run(s, { resume: true })).outcome).toMatchObject({
      reason: "Every phase is done and final acceptance passed",
      ended: { says: "Finished", level: "success" },
    });
    expect(attempts(s)).toEqual([attempt]);
    expect(of(attempt, "final-inputs")).toEqual([]);
    expect(of(attempt, "final-green")).toEqual([]);
    expect(verified(calls)).not.toHaveProperty("notRun");
    expect(verified(calls).checks.map((c) => c.id)).toContain("docs");
    expect(loadReport(s.repo, s.key).final).not.toHaveProperty("notRun");
  });

  it("goes by no paths that the checks file no longer says as the build read them", async () => {
    const { log, ran } = logFile();
    const final = [
      logged(log, "same", ["README.md"]),
      logged(log, "wider", ["README.md"]),
      logged(log, "plain", ["README.md"]),
      logged(log, "line", ["README.md"]),
      logged(log, "slower", ["README.md"]),
    ];
    const state: { s?: Setup } = {};
    const { agent } = scripted({
      hook: (request, context) => {
        // While P2 is built, the user corrects the file.
        if (
          request.stage === "implement" &&
          (context.item as { id: string }).id === "P2" &&
          state.s
        )
          rewrite(state.s, [
            final[0],
            logged(log, "wider", ["README.md", "a.txt"]),
            logged(log, "plain"),
            logged(log, "line", ["README.md"], "; true"),
            { ...logged(log, "slower", ["README.md"]), timeout: 1 },
          ]);
        return undefined;
      },
    });
    state.s = await setup(agent, { final });
    const s = state.s;
    expect((await run(s)).outcome.reason).toMatch(
      /passed\. Not run: same \(nothing it reads changed since the base [0-9a-f]{12}\)$/,
    );
    // The build runs the commands it read as it started, each of them.
    expect(ran()).toEqual(["wider", "plain", "line", "slower"]);
    const [attempt] = attempts(s);
    expect(
      JSON.parse(fs.readFileSync(path.join(attempt, "contract.json"), "utf8"))
        .paths,
    ).toEqual({ same: ["README.md"] });
  });

  it("leaves nothing out once the checks file no longer reads", async () => {
    const { log, ran } = logFile();
    const state: { s?: Setup } = {};
    const { agent } = scripted({
      hook: (request, context) => {
        if (
          request.stage === "implement" &&
          (context.item as { id: string }).id === "P2" &&
          state.s
        )
          fs.writeFileSync(checksFile(state.s.repo.root), "{");
        return undefined;
      },
    });
    state.s = await setup(agent, {
      final: [logged(log, "docs", ["README.md"])],
    });
    expect((await run(state.s)).outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(ran()).toEqual(["docs"]);
    const [attempt] = attempts(state.s);
    expect(
      JSON.parse(fs.readFileSync(path.join(attempt, "contract.json"), "utf8")),
    ).not.toHaveProperty("paths");
  });

  it("runs a check that a fix phase copied under its own id, and gives its second failure no second fix", async () => {
    const { log, ran } = logFile();
    const red = `${log}.red`;
    const readme = (cwd: string, text: string) =>
      fs.writeFileSync(path.join(cwd, "README.md"), text);
    const { agent, calls } = scripted({
      hook: (request, context) => {
        if (request.stage !== "implement") return undefined;
        const { id } = context.item as { id: string };
        const cwd = request.options.cwd as string;
        // P2 changes what the check reads, and the fix phase puts back
        // what the base has there.
        if (id === "P2") readme(cwd, "changed\n");
        if (id === "P3") {
          readme(cwd, "# fixture\n");
          fs.rmSync(red, { force: true });
        }
        return undefined;
      },
    });
    // Red whenever a final acceptance runs it: `arm`, a final check too,
    // comes right before it, and the fix phase's implementer disarms it.
    const s = await setup(agent, {
      final: [
        { id: "arm", run: `touch '${red}'`, timeout: 60, gate: "final" },
        logged(log, "art", ["README.md"], `; test ! -e '${red}'`),
      ],
    });
    const { outcome } = await run(s);
    expect(s.state("P3")).toMatchObject({
      state: "done",
      source: "verify",
      acceptance: [{ id: "P3-art" }],
    });
    // Its inputs are the base's again, and it runs: under its own id, in
    // place of the copy, so that the fix it had is known.
    expect(
      git(s.worktree, "diff", "--stat", "main", "HEAD", "--", "README.md"),
    ).toBe("");
    expect(verified(calls).checks.map((c) => c.id)).toEqual(
      expect.arrayContaining(["arm", "art"]),
    );
    expect(verified(calls).checks.map((c) => c.id)).not.toContain("P3-art");
    expect(verified(calls)).not.toHaveProperty("notRun");
    expect(outcome.reason).toContain(
      "Final acceptance failed: check art. No further fix phase: a fix phase of this build was for check art already",
    );
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2", "P3"]);
    expect(ran().filter((id) => id === "art").length).toBeGreaterThanOrEqual(2);
  });

  const restored = (s: Setup) => loadReport(s.repo, s.key).deliverable;

  it("runs a check that was red until a later run is green on what it reads, and no other for it", async () => {
    const { log, ran } = logFile();
    const script: Script = {
      hook: (request, context) => {
        if (
          request.stage === "implement" &&
          (context.item as { id: string }).id === "P2"
        )
          fs.writeFileSync(
            path.join(request.options.cwd as string, "README.md"),
            "good\n",
          );
        return undefined;
      },
    };
    const art = logged(log, "art", ["README.md"], "; ! grep bad README.md");
    const docs = logged(log, "docs", ["README.md"]);
    const s = await setup(scripted(script).agent, { final: [art, docs] });
    await run(s);
    const green = git(s.worktree, "rev-parse", "HEAD").slice(0, 12);
    expect(ran()).toEqual(["art", "docs"]);

    commit(s, "README.md", "bad\n");
    script.history = [
      { ids: ["outcome"], problem: "p", commits: [SHA], checks: ["art"] },
    ];
    expect((await again(s)).outcome.reason).toContain("check art");
    expect(ran()).toEqual(["art", "docs", "art"]);
    expect(restored(s)).toMatchObject({
      state: "unverified",
      restorable: true,
    });

    // What both read is what both were green on, but art was red since: it
    // runs, under whatever id, before the deliverable is verified again.
    script.history = [];
    rewrite(s, [{ ...art, id: "pics" }, docs]);
    const tip = commit(s, "README.md", "good\n");
    const passed = (id: string, at: string) =>
      `${id} (passed at ${at.slice(0, 12)} on the same inputs)`;
    expect((await again(s)).outcome.reason).toBe(
      `Every phase is done and final acceptance passed. Not run: ${passed("docs", green)}`,
    );
    expect(ran()).toEqual(["art"]);
    expect(restored(s)).toMatchObject({
      state: "verified",
      restored: { by: tip },
    });

    // Green since, on the same inputs.
    commit(s, "notes.txt", "later\n");
    expect((await again(s)).outcome.reason).toContain("Not run: pics (");
    expect(ran()).toEqual([]);

    // Green since on other inputs only: these are the base's.
    commit(s, "README.md", "# fixture\n");
    expect(git(s.worktree, "diff", "main", "--", "README.md")).toBe("");
    expect((await again(s)).outcome.reason).toMatch(
      /passed\. Not run: docs \(nothing it reads changed since the base [0-9a-f]{12}\)$/,
    );
    expect(ran()).toEqual(["art"]);
  });

  it("runs no check again for a deliverable that is unverified over something else", async () => {
    const { log, ran } = logFile();
    const script: Script = {
      ...{ unmet: ["C1"], past: ["C1"] },
      history: [{ ids: ["C1"], problem: "p", commits: [SHA], checks: [] }],
    };
    const s = await setup(scripted(script).agent, {
      final: [
        logged(log, "e2e", ["a.txt"]),
        logged(log, "docs", ["README.md"]),
      ],
    });
    await run(s);
    expect(ran()).toEqual(["e2e"]);
    expect(restored(s)).toMatchObject({
      state: "unverified",
      restorable: true,
    });
    Object.assign(script, { unmet: [], past: [], history: [] });
    const tip = commit(s, "notes.txt", "reworded\n");
    expect((await again(s)).outcome.reason).toMatch(
      /passed\. Not run: e2e \(passed at [0-9a-f]{12} on the same inputs\), docs \(nothing it reads/,
    );
    expect(ran()).toEqual([]);
    expect(restored(s)).toMatchObject({
      state: "verified",
      restored: { by: tip },
    });
  });

  it("runs the check a phase went on with red under another id, and none for a commit anyway over a finding", async () => {
    const { log, ran } = logFile();
    const { agent } = scripted({
      review: (key) => (key === "P2" ? [high()] : []),
    });
    const line = `echo ran >> '${log}'; test -f b.txt`;
    const s = await setup(agent, { lint: line });
    s.judge.choose = answer((title) =>
      title.startsWith("P1") ? "carry" : "commit",
    );
    s.judge.why = "it is broken upstream";
    await run(s, { until: "P1" });
    expect(loadReport(s.repo, s.key).phases[0].checks).toContainEqual({
      id: "lint",
      passed: false,
      accepted: true,
    });
    // It is a final check by now, and reads what the base has.
    fs.writeFileSync(
      checksFile(s.repo.root),
      JSON.stringify({
        ...CHECKS,
        checks: [
          { id: "types", run: "true", timeout: 60, gate: "phase" },
          { ...logged(log, "whole", ["README.md"]), run: line },
          logged(log, "docs", ["README.md"]),
        ],
      }),
    );
    ran();
    expect((await run(s)).outcome.reason).toMatch(
      /passed\. Not run: docs \(nothing it reads/,
    );
    expect(ran()).toEqual(["ran"]);
    // Over P2's finding, of which nobody said that it is gone.
    expect(restored(s)).toMatchObject({ state: "unverified", phase: "P2" });
    expect(restored(s)).not.toHaveProperty("restorable");
  });

  /** `unchangedChecks` over a git that `answer` plays, for one final check `docs`. */
  const decide = (
    answer: (rev: string) => { code?: number; stdout?: string } | Error,
    more: {
      phase?: string;
      acceptance?: string;
      base?: object;
      /** A command of another id that runs the check's line. */
      copy?: boolean;
      /** The phase that has that command was dropped. */
      dropped?: boolean;
      baseline?: string;
      /** A final check without paths, beside docs. */
      other?: string;
      /** The journals of earlier final attempts, and the files beside them. */
      earlier?: Record<string, string>[];
    } = {},
  ) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orca-skip-"));
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const key = "20261225-000000-skip";
    const repo = { root: directory, storage: directory } as never;
    for (const [n, files] of (more.earlier ?? []).entries())
      for (const [name, text] of Object.entries(files)) {
        const file = path.join(loopDir(repo, key), "final", `a-${n}`, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
      }
    const controller = new AbortController();
    const command = (id: string) => ({
      id,
      command: "bash",
      args: ["-c", "true"],
      timeout: 1000,
    });
    const wf = {
      signal: controller.signal,
      exec: {
        exec: async (_command: string, args: string[]) => {
          const result = answer(args[4]);
          if (result instanceof Error) {
            controller.abort(result);
            throw result;
          }
          return { code: 0, stdout: "", stderr: "", killed: false, ...result };
        },
      },
    };
    const decided = unchangedChecks(
      wf as never,
      repo,
      key,
      {
        directory,
        baseCommit: "tip",
        options: {
          checks: more.phase ? [command(more.phase)] : [],
          finalChecks: [
            command("docs"),
            ...(more.other
              ? [{ ...command(more.other), args: ["-c", "false"] }]
              : []),
          ],
        },
      } as never,
      {
        plan: {
          finalAcceptance: more.acceptance ? [command(more.acceptance)] : [],
          phases: more.copy
            ? [
                {
                  acceptance: [{ ...command("P3-docs"), command: "sh" }],
                  ...(more.dropped ? { dropped: "D1" } : {}),
                },
              ]
            : [],
        },
        report: { phases: [] },
        baseline: more.baseline ? [{ check: more.baseline }] : [],
      } as never,
      (more.base ?? { commit: "base" }) as never,
      { docs: ["README.md"] },
    );
    return { decided, journaled: () => of(directory, "final-inputs") };
  };
  const entry = (oid: string) => ({
    stdout: `100644 blob ${oid.repeat(40)}\tREADME.md\0`,
  });

  it("runs a check wherever git gives no sure answer, and stops on an abort", async () => {
    const skipped = decide(() => entry("a"));
    expect(await skipped.decided).toEqual([
      { id: "docs", why: "nothing it reads changed since the base base" },
    ]);
    // An acceptance command that is the check itself is left out with it.
    const same = decide(() => entry("a"), { acceptance: "A1" });
    expect(await same.decided).toEqual([
      {
        id: "docs",
        also: ["A1"],
        why: "nothing it reads changed since the base base",
      },
    ]);
    // The line of a dropped phase runs for nobody, and holds none back.
    const past = decide(() => entry("a"), { copy: true, dropped: true });
    expect(await past.decided).toHaveLength(1);
    for (const answer of [
      // The inputs differ, git fails at the tip or at the base, or was cut off.
      (rev: string) => entry(rev === "tip" ? "a" : "b"),
      (rev: string) => (rev === "tip" ? { code: 128 } : entry("a")),
      (rev: string) => (rev === "base" ? { code: 128 } : entry("a")),
      (rev: string) => (rev === "base" ? { stdout: "" } : entry("a")),
      (rev: string) => ({
        stdout: entry("a").stdout.slice(0, rev === "base" ? -1 : undefined),
      }),
    ]) {
      const { decided, journaled } = decide(answer);
      expect(await decided).toEqual([]);
      expect(journaled()).toHaveLength(1);
    }
    // No base, and an id that a phase check has too. An acceptance command
    // that only reads alike. The baseline names it, or the acceptance command
    // that it is: only a run says that it is green.
    // What it reads at the tip is recorded all the same, for its pass.
    for (const more of [
      { base: { none: "no base" } },
      { phase: "docs" },
      { copy: true },
      { baseline: "docs" },
      { acceptance: "A1", baseline: "A1" },
    ]) {
      const { decided, journaled } = decide(() => entry("a"), more);
      expect(await decided).toEqual([]);
      expect(journaled()).toEqual([
        { inputs: { docs: expect.any(String) }, notRun: [], red: [] },
      ]);
    }
    // What is known of another check holds none back, and a check
    // without paths is not looked up as `constructor` of the paths.
    const asked: string[] = [];
    const mixed = decide(
      (rev) => {
        asked.push(rev);
        return entry("a");
      },
      { baseline: "e2e", other: "constructor" },
    );
    expect((await mixed.decided).map((c) => c.id)).toEqual(["docs"]);
    expect(asked).toEqual(["tip", "base"]);
    expect(mixed.journaled()).toEqual([
      {
        inputs: { docs: expect.any(String) },
        notRun: [expect.anything()],
        red: [],
      },
    ]);
    // An abort is no answer, and nothing is decided.
    const stopped = new Error("stopped");
    for (const at of ["tip", "base"]) {
      const { decided, journaled } = decide((rev) =>
        rev === at ? stopped : entry("a"),
      );
      await expect(decided).rejects.toBe(stopped);
      expect(journaled()).toEqual([]);
    }
  });

  it("runs a check for a red that no record places, until it is green in an acceptance that knew of it", async () => {
    const first = decide(() => entry("a"));
    await first.decided;
    const { inputs } = first.journaled()[0] as {
      inputs: Record<string, string>;
    };
    const lines = (...entries: [string, unknown][]) => ({
      "events.jsonl": entries
        .map(
          ([type, data]) =>
            `${JSON.stringify({ version: VERSION, at: "2026-12-25T00:00:00.000Z", type, data })}\n`,
        )
        .join(""),
    });
    const ran = (id: string, ok: boolean): [string, unknown] => [
      "final-ran",
      { suite: "final", result: { id, ok, detail: "" } },
    ];
    /** An acceptance in which docs was green, after what it says was red. */
    const green = (...red: string[]) =>
      lines(["final-inputs", { inputs, notRun: [], red }], ran("docs", true), [
        "final-green",
        {
          commit: "c",
          checks: [{ id: "docs", line: "bash -c true", inputs: inputs.docs }],
        },
      ]);
    const older = (ok: boolean) => ({
      ...lines(["final-concluded", { outcome: "passed" }]),
      "verification/final.json": JSON.stringify([
        { id: "docs", ok, detail: "" },
      ]),
    });
    for (const [left, red, ...earlier] of [
      [1, [], green()],
      // Green after it was red, and before.
      [
        1,
        ["a-0/final/docs"],
        lines(ran("docs", false)),
        green("a-0/final/docs"),
      ],
      [0, ["a-0/final/docs"], lines(ran("docs", false)), green()],
      // An id whose command nothing says may be of any.
      [0, ["a-0/final/other"], lines(ran("other", false))],
      // An attempt from before the journal had its results.
      [1, [], older(true)],
      [0, ["a-0/final/docs"], older(false)],
      [0, ["a-0"], { ...older(true), "verification/final.json": "{" }],
      // One that ran nothing, and one that does not read.
      [1, [], lines()],
      [0, ["a-0"], { "events.jsonl": "{\n" }],
      [1, ["a-0"], { "events.jsonl": "{\n" }, green("a-0")],
    ] as [number, string[], ...Record<string, string>[]][]) {
      const { decided, journaled } = decide(() => entry("a"), { earlier });
      expect(await decided, JSON.stringify(earlier)).toHaveLength(left);
      expect((journaled()[0] as { red: string[] }).red).toEqual(red);
    }
    // The pass it names is the one that came after the failure.
    const before = lines(
      ["final-inputs", { inputs, notRun: [], red: [] }],
      [
        "final-green",
        {
          commit: "early",
          checks: [{ id: "docs", line: "bash -c true", inputs: inputs.docs }],
        },
      ],
    );
    const { decided } = decide(() => entry("a"), {
      base: { none: "no base" },
      earlier: [before, lines(ran("docs", false)), green("a-1/final/docs")],
    });
    expect(await decided).toEqual([
      { id: "docs", why: "passed at c on the same inputs" },
    ]);
  });

  it.each([
    [
      "goes on with no acceptance that left out a check which was red since",
      { paths: ["README.md"], attempts: 3 },
    ],
    [
      "goes on with no acceptance in which a check was green that was red since",
      { paths: undefined, attempts: 3 },
    ],
    // Whether anything was red since cannot be told of one from before an update.
    [
      "goes on with an acceptance that does not say what had been red",
      { paths: ["README.md"], attempts: 2 },
    ],
  ])("%s", async (_what, { paths, attempts: count }) => {
    const { log, ran } = logFile();
    const script: Script = {};
    let stop: (() => void) | undefined;
    script.hook = (request) => {
      if (request.stage !== "verify" || !stop) return undefined;
      stop();
      stop = undefined;
      throw new Error("killed");
    };
    const s = await setup(scripted(script).agent, {
      final: [
        logged(log, "art", paths, "; ! grep bad README.md"),
        logged(log, "docs", ["README.md"]),
      ],
    });
    // It leaves out what has paths, and is stopped as it is judged.
    stop = () => s.executor.active.get(s.key)?.stop("now");
    await run(s);
    expect(stop).toBeUndefined();
    const tip = git(s.worktree, "rev-parse", "HEAD");
    expect(attempts(s)).toHaveLength(1);
    expect(ran()).toEqual(paths ? [] : ["art"]);
    if (count === 2) {
      const journal = path.join(attempts(s)[0], "events.jsonl");
      const text = fs.readFileSync(journal, "utf8");
      expect(text).toContain(',"red":[]');
      fs.writeFileSync(journal, text.replace(',"red":[]', ""));
    }

    // On another tip art is red.
    commit(s, "README.md", "bad\n");
    script.history = [
      { ids: ["outcome"], problem: "p", commits: [SHA], checks: ["art"] },
    ];
    await again(s);
    expect(ran()).toEqual(["art", "docs", "art"]);

    // Back at the first, the one that was stopped would verify it unseen.
    git(s.worktree, "reset", "-q", "--hard", tip);
    script.history = [];
    expect((await again(s)).outcome.reason).toMatch(
      count === 3
        ? /passed\. Not run: docs \(nothing it reads/
        : /passed\. Not run: art /,
    );
    expect(ran()).toEqual(count === 3 ? ["art"] : []);
    expect(attempts(s)).toHaveLength(count);
    expect(restored(s)).toMatchObject({
      state: "verified",
      restored: { by: tip },
    });
  });

  it("goes on with an acceptance whose own red command has the line of a check it left out", async () => {
    const { log, ran } = logFile();
    const both = logged(log, "both", undefined, "; false");
    const { s, calls } = await interrupted([
      { ...both, id: "art", paths: ["README.md"] },
      both,
    ]);
    expect(ran()).toEqual(["both", "both"]);
    await again(s);
    // Its red stands, and nothing runs for a third time.
    expect(attempts(s)).toHaveLength(1);
    expect(ran()).toEqual([]);
    expect(verified(calls).checks).toContainEqual(
      expect.objectContaining({ id: "both", ok: false }),
    );
  });

  /**
   * A final check that counts its runs in a file outside the worktree, and
   * ends each as `script` says, with the number of the run in `$n` and the
   * file's directory in `$d`.
   */
  const counting = (id: string, script: string, paths?: string[]) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orca-count-"));
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const count = path.join(directory, "count");
    return {
      directory,
      runs: () =>
        fs.existsSync(count) ? fs.readFileSync(count, "utf8").length : 0,
      check: {
        id,
        run: `d='${directory}'; printf x >> "$d/count"; n=$(($(wc -c < "$d/count"))); echo "run $n"; ${script}`,
        timeout: 60,
        gate: "final",
        ...(paths ? { paths } : {}),
      },
    };
  };
  const report = (s: Setup) =>
    fs.readFileSync(
      path.join(objectiveDir(s.repo, s.key), "report.md"),
      "utf8",
    );

  it("takes a check that is red and then green on the same tree as passed, and says that it was red", async () => {
    const { log, ran } = logFile();
    const flaky = counting("flaky", "test $n -gt 1 || exit 3", ["a.txt"]);
    const { agent, calls } = scripted();
    const s = await setup(agent, {
      final: [logged(log, "e2e", ["a.txt"]), flaky.check],
    });
    const { outcome } = await run(s);
    const said =
      "Passed only when run again: flaky (the first run ended with exit code 3)";
    expect(outcome).toMatchObject({
      done: ["P1", "P2"],
      reason: `Every phase is done and final acceptance passed. ${said}`,
      ended: {
        says: "Finished, 1 check passed only when run again",
        level: "success",
      },
    });
    // Only the red one ran again, once, and no fix phase came of it.
    expect(flaky.runs()).toBe(2);
    expect(ran()).toEqual(["e2e"]);
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
    const [attempt] = attempts(s);
    expect(of(attempt, "final-again")).toEqual([{ ids: ["flaky"] }]);
    // The verifier judges the second run, and is told of the first.
    expect(calls("verify")).toHaveLength(1);
    const context = verified(calls) as ReturnType<typeof verified> & {
      checks: { id: string; ok: boolean; detail: string }[];
      intermittent?: object[];
    };
    expect(context.checks.find((c) => c.id === "flaky")).toMatchObject({
      ok: true,
      detail: expect.stringContaining("run 2"),
    });
    expect(context.intermittent).toEqual([
      { id: "flaky", first: "ended with exit code 3" },
    ]);
    // The first failure is kept whole, and every surface names it.
    const output = path.join(
      path.relative(objectiveDir(s.repo, s.key), attempt),
      "verification",
      "final.json",
    );
    const intermittent = [
      { id: "flaky", first: "ended with exit code 3", output },
    ];
    expect(
      JSON.parse(
        fs.readFileSync(path.join(objectiveDir(s.repo, s.key), output), "utf8"),
      ),
    ).toContainEqual(
      expect.objectContaining({
        id: "flaky",
        ok: false,
        code: 3,
        detail: expect.stringContaining("run 1"),
      }),
    );
    expect(
      journalEvents(s.repo, s.key).findLast(
        (e) => e.type === "final-acceptance",
      )?.data,
    ).toMatchObject({ passed: true, intermittent });
    expect(report(s)).toContain(`${said}\n\n[flaky first run](<${output}>)`);
    expect(lastWords(s)).toContain(said);
    // The status says it once, beside the acceptance.
    const status = await liveDigest(exec, s.repo, s.key);
    expect(status.split(said)).toHaveLength(2);
    expect(status).toMatch(/\nDeliverable: verified$/);
    const digest = async () =>
      (await objectiveDigest(exec, s.repo, s.key)).digest;
    expect((await digest()).split(said)).toHaveLength(2);
    // Still verified, and still said once, over a phase that has not begun.
    addAdHocPhase(s.repo, s.key, notesPhase());
    for (const text of [
      await digest(),
      await liveDigest(exec, s.repo, s.key),
    ]) {
      expect(text).toContain(`Deliverable: verified · ${said}`);
      expect(text.split(said)).toHaveLength(2);
    }
    expect(report(s)).toContain(`${said}\n\n[flaky first run](<${output}>)`);
    // Its pass is no pass that a later acceptance leaves it out for: the
    // same inputs gave both.
    expect(of(attempt, "final-green")).toEqual([
      {
        commit: git(s.worktree, "rev-parse", "HEAD"),
        checks: [expect.objectContaining({ id: "e2e" })],
      },
    ]);
  });

  it("takes a check that is red twice as failed, and runs it no third time", async () => {
    const { log, ran } = logFile();
    const bad = counting("bad", "exit 3");
    const { agent, calls, interrupt } = interruptAt("verify");
    const s = await setup(agent, {
      final: [logged(log, "e2e"), bad.check],
    });
    // Up to the verifier of the first acceptance: what a red check leads to
    // from there is as before.
    await interrupt(s.executor.start(s.ctx, s.repo, s.key));
    expect(bad.runs()).toBe(2);
    expect(ran()).toEqual(["e2e"]);
    const [attempt] = attempts(s);
    expect(of(attempt, "final-again")).toEqual([{ ids: ["bad"] }]);
    const context = verified(calls) as ReturnType<typeof verified> & {
      checks: { id: string; ok: boolean; detail: string }[];
    };
    // The second run is the result.
    expect(context.checks.find((c) => c.id === "bad")).toMatchObject({
      ok: false,
      detail: expect.stringContaining("run 2"),
    });
    expect(context).not.toHaveProperty("intermittent");
  });

  /** Starts a build, stops it at once when `file` is there, and says how it ended. */
  const stoppedAt = async (s: Setup, file: string) => {
    const loop = await s.executor.start(s.ctx, s.repo, s.key);
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true));
    loop.stop("now");
    return (await loop.done).reason;
  };
  const passedAgain = (...ids: string[]) =>
    `Every phase is done and final acceptance passed. Passed only when run again: ${ids.map((id) => `${id} (the first run ended with exit code 3)`).join(", ")}`;

  it("keeps a red that was seen before a stop in the first run, and gives it one second run", async () => {
    // Green from its second run on: run from the start after the stop, it
    // would have passed with nothing to say that it was red.
    const a = counting("a", "test $n -gt 1 || exit 3", ["a.txt"]);
    // Its first run waits to be killed.
    const b = counting("b", 'test $n -gt 1 || { : > "$d/first"; sleep 600; }');
    const { agent, calls } = scripted();
    const s = await setup(agent, { final: [a.check, b.check] });
    // A stop is no result: nothing is judged, and nothing recorded.
    expect(await stoppedAt(s, path.join(b.directory, "first"))).toMatch(
      /^Stopped during final acceptance/,
    );
    expect(calls("verify")).toHaveLength(0);
    const [attempt] = attempts(s);
    expect(of(attempt, "final-ran")).toMatchObject([
      { suite: "final", result: { id: "lint", ok: true } },
      { suite: "final", result: { id: "a", ok: false } },
    ]);
    expect(of(attempt, "final-again")).toEqual([]);

    expect((await again(s)).outcome.reason).toBe(passedAgain("a"));
    expect(attempts(s)).toEqual([attempt]);
    // The suite went on at b, whose killed run was none; then a alone ran again.
    expect([a.runs(), b.runs()]).toEqual([2, 2]);
    expect(of(attempt, "final-again")).toEqual([{ ids: ["a"] }]);
    // The file the report links has the red run beside the rest.
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(attempt, "verification", "final.json"),
          "utf8",
        ),
      ).map((c: { id: string; ok: boolean }) => [c.id, c.ok]),
    ).toEqual([
      ["lint", true],
      ["a", false],
      ["b", true],
      ["A1", true],
      ["A2", true],
      ["final", true],
    ]);
    expect(of(attempt, "final-green")).toEqual([
      { commit: git(s.worktree, "rev-parse", "HEAD"), checks: [] },
    ]);
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
  });

  it("gives no check a third run after a stop in the second, and runs nothing again that was through", async () => {
    const { log, ran } = logFile();
    // Green on its second run alone: a third would reverse it.
    const a = counting("a", "test $n -eq 2 || exit 3");
    // Its second run waits to be killed.
    const b = counting(
      "b",
      'case $n in 1) exit 3;; 2) : > "$d/second"; sleep 600;; esac',
    );
    const { agent, calls } = scripted();
    const s = await setup(agent, {
      final: [logged(log, "e2e"), a.check, b.check],
    });
    expect(await stoppedAt(s, path.join(b.directory, "second"))).toMatch(
      /^Stopped during final acceptance/,
    );
    expect(calls("verify")).toHaveLength(0);
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
    const [attempt] = attempts(s);
    expect(of(attempt, "final-again")).toEqual([{ ids: ["a", "b"] }]);

    expect((await again(s)).outcome.reason).toBe(passedAgain("a", "b"));
    // The same attempt went on: which ones run again was decided once.
    expect(attempts(s)).toEqual([attempt]);
    expect(ran()).toEqual(["e2e"]);
    expect([a.runs(), b.runs()]).toEqual([2, 3]);
    expect(of(attempt, "final-again")).toHaveLength(1);
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
  });

  it("takes a check that ran out of time and then passed as intermittent too", async () => {
    // Long enough for its second run on a busy machine.
    const slow = {
      ...counting("slow", "test $n -gt 1 || sleep 600", ["a.txt"]).check,
      timeout: 3,
    };
    const { agent } = scripted();
    const s = await setup(agent, { final: [slow] });
    const { outcome } = await run(s);
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed. Passed only when run again: slow (the first run ran out of time)",
    );
    const [attempt] = attempts(s);
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(attempt, "verification", "final.json"),
          "utf8",
        ),
      ),
    ).toContainEqual(
      expect.objectContaining({
        id: "slow",
        ok: false,
        killed: true,
        detail: expect.stringContaining("run 1"),
      }),
    );
    expect(of(attempt, "final-green")).toEqual([
      { commit: git(s.worktree, "rev-parse", "HEAD"), checks: [] },
    ]);
  });

  it("does not run a red check again once the worktree left the branch while the build waited for its turn", async () => {
    // Its first run waits for the test, which is next in the queue by then.
    const flaky = counting(
      "flaky",
      'test $n -gt 1 || { : > "$d/first"; while ! test -e "$d/go"; do sleep 0.05; done; exit 3; }',
    );
    const { agent, calls } = scripted();
    const s = await setup(agent, { final: [flaky.check] });
    const loop = await s.executor.start(s.ctx, s.repo, s.key);
    await vi.waitFor(() =>
      expect(fs.existsSync(path.join(flaky.directory, "first"))).toBe(true),
    );
    const turn = takeCheckSlot(
      s.repo,
      "another",
      new AbortController().signal,
      () => fs.writeFileSync(path.join(flaky.directory, "go"), ""),
    );
    const release = await turn;
    const [attempt] = attempts(s);
    // The second run waits behind it, having looked at the worktree before.
    await vi.waitFor(() =>
      expect(
        of(attempt, "checks-wait").map((e) => (e as { id: string }).id),
      ).toContain("final/runs/again"),
    );
    git(s.worktree, "checkout", "-q", "--detach");
    release();
    expect((await loop.done).reason).toContain(
      "The objective worktree is no longer on",
    );
    expect(flaky.runs()).toBe(1);
    expect(calls("verify")).toHaveLength(0);
  });

  /** Two phases whose own acceptance has the command of the check `counter`. */
  const asked = (script: string) => {
    const count = path.join(script, "count");
    const own = (n: number, timeout: number) => ({
      id: `A${n}`,
      command: "sh",
      args: [path.join(script, "suite")],
      timeout,
    });
    return {
      suite: (body: string) =>
        fs.writeFileSync(
          path.join(script, "suite"),
          `printf x >> ${count}; n=$(wc -c < ${count}); echo "run $n"; ${body}\n`,
        ),
      runs: () => fs.readFileSync(count, "utf8").length,
      check: {
        id: "suite",
        run: `sh ${script}/suite`,
        timeout: 5,
        gate: "final",
      },
      phases: [
        phase(1, { design: ["G7"], acceptance: [own(1, 10_000)] }),
        phase(2, { acceptance: [own(2, 20_000)] }),
      ],
    };
  };
  const scratch = () => {
    const directory = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "orca-suite-")),
    );
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
  };

  it("runs a command once for all who ask for it, and again once when it is red", async () => {
    const shared = asked(scratch());
    // Two runs are the phases' own.
    shared.suite("test $n -ne 3 || exit 3");
    const { agent, calls } = scripted();
    const s = await setup(agent, {
      final: [shared.check],
      phases: shared.phases,
    });
    expect((await run(s)).outcome.reason).toBe(
      "Every phase is done and final acceptance passed. Passed only when run again: suite (A1 and A2 ask for it too; the first run ended with exit code 3)",
    );
    expect(shared.runs()).toBe(4);
    const [attempt] = attempts(s);
    expect(
      of(attempt, "final-ran").map(
        (e) => (e as { result: { id: string } }).result.id,
      ),
    ).toEqual(["lint", "suite", "final", "suite"]);
    expect(of(attempt, "final-again")).toEqual([
      { ids: ["suite", "A1", "A2"] },
    ]);
    // Every id has the result, and the inspector sees one run.
    expect(verified(calls).checks.map((c) => c.id)).toEqual([
      "lint",
      "suite",
      "A1",
      "A2",
      "final",
    ]);
    const { prompt } = calls("verify")[0];
    expect(prompt.match(/^- .*suite.*: .*$/gm)).toEqual([
      expect.stringMatching(/^- suite, A1, A2: /),
    ]);
  });

  it("has a command that is red twice repaired once, for all who ask for it", async () => {
    const shared = asked(scratch());
    shared.suite("test $n -lt 3 || test $n -gt 4 || exit 3");
    const { agent } = scripted();
    const s = await setup(agent, {
      final: [shared.check],
      phases: shared.phases,
    });
    const { outcome } = await run(s);
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(s.state("P3")).toMatchObject({
      title: "Restore suite after P2",
      acceptance: [{ id: "P3-suite" }],
    });
    // Two in the phases, two in the acceptance, one each in the fix phase
    // and the acceptance after it.
    expect(shared.runs()).toBe(6);
  });

  it("leaves out what a phase asked for with the check that it is", async () => {
    const shared = asked(scratch());
    shared.suite("true");
    const { agent, calls } = scripted();
    const s = await setup(agent, {
      final: [{ ...shared.check, paths: ["README.md"] }],
      phases: shared.phases,
    });
    expect((await run(s)).outcome.reason).toMatch(
      /passed\. Not run: suite \(A1 and A2 ask for it too; nothing it reads changed since the base [0-9a-f]{12}\)$/,
    );
    expect(shared.runs()).toBe(2);
    expect(verified(calls).checks.map((c) => c.id)).toEqual(["lint", "final"]);
    expect(calls("verify")[0].prompt).toContain(
      "- suite, A1, A2: nothing it reads changed since the base",
    );
  });

  it("leaves out by the ids it says, a fix phase's copy with them, and gives a run the longest limit of them", () => {
    const make = (id: string, timeout: number) => ({
      id,
      command: "make",
      args: ["art-test"],
      timeout,
    });
    const done = { state: "done" as const };
    const plan = {
      ...installed([
        phase(1, { ...done, acceptance: [make("A1", 9)] }),
        phase(2, {
          ...done,
          source: "verify",
          acceptance: [make("P2-art", 30)],
        }),
      ]),
      finalAcceptance: [make("art", 60)],
    };
    const finalChecks = [make("art", 5), make("slow", 5)];
    const ids = (notRun?: { id: string; also?: string[]; why: string }[]) =>
      finalCommands({ checks: [], finalChecks }, plan, notRun).map(
        (c) => `${c.id} ${c.timeout}`,
      );
    expect(ids()).toEqual(["art 60", "slow 5", "A1 9"]);
    // What proves a phase's work is still known with the check left out.
    expect(ids([{ id: "art", why: "x" }])).toEqual(["slow 5", "A1 9"]);
    expect(ids([{ id: "art", also: ["slow", "A1"], why: "x" }])).toEqual([]);
    // One that only comes to the same is its phase's own: it shares the run, and
    // what the baseline accepts of another id does not excuse it.
    const [first, copy] = plan.phases;
    const other = {
      ...plan,
      phases: [
        first,
        {
          ...copy,
          acceptance: [
            {
              ...copy.acceptance[0],
              command: "bash",
              args: ["-c", "make art-test"],
            },
          ],
        },
      ],
    };
    const all = finalCommands({ checks: [], finalChecks }, other);
    expect(sharedRuns(all).map((r) => r.ids)).toEqual([
      ["art", "slow", "A1", "P2-art"],
    ]);
  });

  it("goes on by each id with an attempt that an older Orca began", async () => {
    const shared = asked(scratch());
    // Green for the check, red under the phase's id, and green again.
    shared.suite("test $n -ne 4 || exit 3");
    const { agent } = scripted();
    const s = await setup(agent, {
      final: [shared.check],
      phases: shared.phases,
    });
    // What that Orca froze says nothing of a command that runs once.
    const writeJson = store.writeJson;
    const spy = vi
      .spyOn(store, "writeJson")
      .mockImplementation((file, value) =>
        writeJson(
          file,
          file.endsWith("contract.json")
            ? { ...(value as object), once: undefined }
            : value,
        ),
      );
    try {
      expect((await run(s)).outcome.reason).toBe(passedAgain("A1"));
    } finally {
      spy.mockRestore();
    }
    // Two in the phases, one for each of three ids, and A1's second.
    expect(shared.runs()).toBe(6);
  });

  it("leaves no pass of a check that has the line of one that was red, whatever each read", async () => {
    // One script under two ids, whose lines only read alike, so each runs: red
    // on its first run, which is a's, whose inputs git does not give, since the
    // tip lacks the path.
    const a = counting("a", "test $n -gt 1 || exit 3", ["nowhere"]);
    const { agent } = scripted();
    const s = await setup(agent, {
      final: [
        a.check,
        { ...a.check, run: `${a.check.run} `, id: "b", paths: ["a.txt"] },
      ],
    });
    expect((await run(s)).outcome.reason).toBe(passedAgain("a"));
    expect(a.runs()).toBe(3);
    const [attempt] = attempts(s);
    expect(of(attempt, "final-inputs")).toEqual([
      { inputs: { b: expect.any(String) }, notRun: [], red: [] },
    ]);
    expect(of(attempt, "final-green")).toEqual([
      { commit: git(s.worktree, "rev-parse", "HEAD"), checks: [] },
    ]);
  });

  it.each([
    ["the link to its output", "check-output"],
    ["the file of the results", "file"],
  ] as const)(
    "goes by the journal of what ran where a suite was cut off before %s was written, in either run",
    async (_what, at) => {
      // Green on its second run alone: forgotten, it would pass without a
      // word, and a third run would reverse it. Each run leaves a file.
      const a = counting(
        "a",
        'echo "run $n" > "$ORCA_OUTPUT_DIR/said.txt"; test $n -eq 2 || exit 3',
      );
      const { agent } = scripted();
      const s = await setup(agent, { final: [a.check] });
      // Once in each run, right after a's result is in the journal.
      const cuts = new Set(["final", "final-again"]);
      const cutOnce = (suite: string) => {
        if (!cuts.delete(suite)) return;
        throw new Error("cut off");
      };
      const event = store.event;
      const writeJson = store.writeJson;
      const spies = [
        vi.spyOn(store, "event").mockImplementation((directory, type, data) => {
          const output = data as { check: string; directory: string };
          if (at === "check-output" && type === at && output.check === "a")
            cutOnce(path.basename(output.directory).replace(/-a-[^-]+$/, ""));
          return event(directory, type, data);
        }),
        vi.spyOn(store, "writeJson").mockImplementation((file, value) => {
          const name = path.basename(file, ".json");
          if (
            at === "file" &&
            cuts.has(name) &&
            (value as { id: string }[]).at(-1)?.id === "a"
          )
            cutOnce(name);
          writeJson(file, value);
        }),
      ];
      try {
        // The step is tried again by itself, as after any failure.
        expect((await run(s)).outcome.reason).toBe(passedAgain("a"));
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect(cuts.size).toBe(0);
      // No result was lost, and none run for a third time.
      expect(a.runs()).toBe(2);
      const [attempt] = attempts(s);
      const ofA = (type: string) =>
        of(attempt, type).filter(
          (e) =>
            ((e as { result?: { id: string } }).result?.id ??
              (e as { check: string }).check) === "a",
        );
      expect(ofA("final-ran")).toMatchObject([
        { suite: "final", result: { ok: false } },
        { suite: "final-again", result: { ok: true } },
      ]);
      // One link for each run, to what that run wrote.
      expect(
        (ofA("check-output") as { directory: string }[]).map((o) =>
          fs.readFileSync(path.join(o.directory, "said.txt"), "utf8"),
        ),
      ).toEqual(["run 1\n", "run 2\n"]);
      // Both files are whole, from the journal.
      const file = (name: string) =>
        JSON.parse(
          fs.readFileSync(path.join(attempt, "verification", name), "utf8"),
        ).flatMap((c: { id: string; ok: boolean }) =>
          c.id === "a" ? [c.ok] : [],
        );
      expect(file("final.json")).toEqual([false]);
      expect(file("final-again.json")).toEqual([true]);
    },
  );

  it("takes no result of a red check that left the branch, and does not run it again there", async () => {
    // At the same commit and tree: only the branch says that it moved.
    const leaves = counting("leaves", "git checkout -q --detach; exit 3");
    const { agent, calls } = scripted();
    const s = await setup(agent, { final: [leaves.check] });
    const { outcome } = await run(s);
    expect(outcome.reason).toContain("The objective worktree is no longer on");
    expect(leaves.runs()).toBe(1);
    expect(calls("verify")).toHaveLength(0);
    const [attempt] = attempts(s);
    // Of what ran before it alone.
    expect(of(attempt, "final-ran")).toMatchObject([
      { result: { id: "lint" } },
    ]);
    expect(of(attempt, "final-again")).toEqual([]);
  });
});

describe("a loop's agents and the shared log root", () => {
  const spent = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 };
  /**
   * A stage runner that really spawns, as the session's does, each child
   * answering what `script` answers; `logs.root` is set once the repository
   * exists.
   */
  function spawning(script: StageScript) {
    const requests: StageScriptRequest[] = [];
    const spawned: string[] = [];
    const logs = { root: "" };
    const agent: StageScript = async (request) => {
      requests.push(request);
      const value = await script(request);
      const handle = spawnScripted(
        { cwd: request.options.cwd ?? "/", logRoot: logs.root },
        { name: request.stage, description: "", systemPrompt: "" },
        {
          ...request.options,
          prompt: request.prompt,
          outputSchema: request.schema,
        },
        { value, tokens: spent },
      );
      spawned.push(handle.id);
      const result = await handle.wait();
      if (result.status !== "completed") throw new Error(result.errorMessage);
      return result.value as never;
    };
    return { agent, requests, spawned, logs };
  }

  it("refers to each stage's session from the attempt's workflow journal, and reports each phase's tokens once", async () => {
    const { agent, requests, spawned, logs: at } = spawning(scripted().agent);
    const s = await setup(agent);
    const logs = await refreshLogRoot(exec, s.worktree);
    at.root = logs;
    expect(logs).toBe(logRootOf(s.repo.commonDir));
    const { outcome } = await run(s);
    expect(outcome).toMatchObject({ done: ["P1", "P2"] });

    // implement and review for each phase, then the final verify.
    expect(spawned).toHaveLength(5);
    const attempt = (phase: string) =>
      path.join(loopDir(s.repo, s.key), phase, "1");
    expect(attemptSessions(attempt("P1"))).toEqual(spawned.slice(0, 2));
    expect(attemptSessions(attempt("P2"))).toEqual(spawned.slice(2, 4));
    expect(objectiveSessions(s.repo, s.key)).toEqual(spawned);
    // The journals hold references, never a path.
    for (const journalFile of attemptJournals(attempt("P1")))
      expect(fs.readFileSync(journalFile, "utf8")).not.toContain(logs);

    // Each child says what it worked for, and no directory of the attempt
    // or of the objective worktree holds a transcript.
    expect(requests.map((request) => request.options.subject)).toEqual([
      { objective: s.key, attempt: expect.any(String), phase: "P1" },
      { objective: s.key, attempt: expect.any(String), phase: "P1" },
      { objective: s.key, attempt: expect.any(String), phase: "P2" },
      { objective: s.key, attempt: expect.any(String), phase: "P2" },
      { objective: s.key, attempt: expect.any(String), phase: "final" },
    ]);
    for (const request of requests)
      expect(request.options).not.toHaveProperty("storageRoot");
    // Only the implementer gets the web; reviews and verify stay offline.
    expect(
      requests.map((request) => [request.stage, request.options.web === true]),
    ).toEqual([
      ["implement", true],
      ["code-review", false],
      ["implement", true],
      ["code-review", false],
      ["verify", false],
    ]);
    expect(fs.existsSync(path.join(attempt("P1"), "agents"))).toBe(false);
    expect(git(s.worktree, "status", "--porcelain", "--ignored")).toBe("");
    expect(
      recordedAgents(logs, spawned).map((recorded) => recorded.status),
    ).toEqual(Array(5).fill("completed"));

    // Two agents a phase, each counted once.
    const twice = { ...spent, input: 20, output: 4 };
    expect(
      loadReport(s.repo, s.key).phases.map((row) => [row.id, row.usage]),
    ).toEqual([
      ["P1", twice],
      ["P2", twice],
    ]);
  });

  it("names the attempt and phase on a baseline comparison's reviewer, which the attempt's journal refers to", async () => {
    // A repair that changes nothing and says the check is red at the base.
    const {
      agent,
      requests,
      spawned,
      logs: at,
    } = spawning(
      scripted({
        hook: (request) =>
          request.stage === "repair"
            ? {
                message: "feat: unchanged",
                summary:
                  "Nothing to repair.\nRed at base: lint — exits 1 on every tree, this one's parent included",
                status: "done",
                questions: [],
                declines: [],
                readings: [],
              }
            : undefined,
      }).agent,
    );
    const s = await setup(agent, {
      lint: 'echo old; echo "time $RANDOM$RANDOM$RANDOM"; exit 1',
    });
    at.root = await refreshLogRoot(exec, s.worktree);
    s.judge.choose = answer((_title, ids) =>
      ids.find((id) => id === "baseline"),
    );
    s.judge.why = "The existing failure";
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);

    // The comparisons: a reviewer at the objective base, asked from inside
    // P2's attempt and from final acceptance.
    const comparisons = requests.filter((request) =>
      request.prompt.includes("Compare the failing command"),
    );
    const phases = comparisons.map((request) => request.options.subject?.phase);
    expect([...new Set(phases)]).toEqual(["P1", "P2", "final"]);
    for (const request of comparisons)
      expect(request.options.subject).toEqual({
        objective: s.key,
        attempt: expect.any(String),
        phase: expect.any(String),
      });
    const recorded = recordedAgents(at.root, spawned);
    // A comparison runs in its own snapshot of the base, so its recording
    // is the one made there.
    const compared = ["P1", "P2", "final"].map((phase) => {
      const cwd = comparisons[phases.indexOf(phase)]?.options.cwd;
      return recorded.find((agent) => agent.cwd === cwd);
    });
    expect(compared).toMatchObject([
      {
        name: "code-review",
        objective: s.key,
        phase: "P1",
        status: "completed",
      },
      {
        name: "code-review",
        objective: s.key,
        phase: "P2",
        status: "completed",
      },
      {
        name: "code-review",
        objective: s.key,
        phase: "final",
        status: "completed",
      },
    ]);
    // Each is its attempt's own: the same attempt as that phase's stages.
    const p2 = recorded.find(
      (agent) => agent.phase === "P2" && agent.name === "implement",
    );
    expect(compared[1]?.attempt).toBe(p2?.attempt);
    expect(new Set(compared.map((agent) => agent?.attempt)).size).toBe(3);
    // The attempt's workflow journal refers to it, and the objective's
    // journal, which holds the discussion's agents, to none of these.
    expect(
      attemptSessions(path.join(loopDir(s.repo, s.key), "P2", "1")),
    ).toContain(compared[1]?.id);
    expect(objectiveSessions(s.repo, s.key).sort()).toEqual(
      [...spawned].sort(),
    );
    expect(
      journalEvents(s.repo, s.key).filter((e) => e.type === "agent"),
    ).toEqual([]);
  });
});

describe("a phase report's usage", () => {
  const tokens = (input: number) => ({
    input,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
  const logsOf = (directory: string) => path.join(directory, "logs");
  /** A settled child's recording under the attempt's log root. */
  const record = (
    directory: string,
    index: number,
    usage: ReturnType<typeof tokens> | undefined,
    start: object = {},
  ): string => {
    const id = `20260901-10000${index}-implement-abc12${index}`;
    const lines = [
      {
        seq: 0,
        at: "2026-09-01T10:00:00.000Z",
        type: "session.start",
        id,
        agent: "implement",
        description: "",
        harness: "pi",
        model: null,
        cwd: directory,
        ...start,
      },
      {
        seq: 1,
        at: "2026-09-01T10:01:00.000Z",
        type: "session.end",
        status: usage === undefined ? "failed" : "completed",
        exitCode: usage === undefined ? 1 : 0,
        ...(usage === undefined ? {} : { tokens: usage }),
      },
    ];
    fs.mkdirSync(logsOf(directory), { recursive: true });
    fs.writeFileSync(
      path.join(logsOf(directory), `${id}.jsonl`),
      lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
    );
    return id;
  };
  /** A workflow journal of the attempt that refers to `sessions`. */
  const refer = (directory: string, name: string, sessions: string[]) => {
    fs.mkdirSync(path.join(directory, "workflow"), { recursive: true });
    fs.writeFileSync(
      path.join(directory, "workflow", `${name}.jsonl`),
      sessions
        .map(
          (sessionId) =>
            `${JSON.stringify({ type: "agent", at: "2026-09-01T10:00:00.000Z", phase: "workflow", name: "implement", sessionId })}\n`,
        )
        .join(""),
    );
  };
  /**
   * An attempt directory whose workflow journal refers to agents that ended
   * with these totals, or none; their recordings are under its log root.
   */
  const attempt = (usages: Array<ReturnType<typeof tokens> | undefined>) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orca-usage-"));
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    refer(
      directory,
      "20260901-100000-objective-loop-aaaaaa",
      usages.map((usage, index) => record(directory, index, usage)),
    );
    return directory;
  };
  /** `phaseReport` over the attempt's own log root. */
  const report = (directory: string) =>
    phaseReport(phase(1), [], directory, undefined, logsOf(directory));
  const markdown = (entry: ReturnType<typeof phaseReport>) =>
    renderReport(recordPhase(emptyReport(), entry), {
      objective: objective(),
      decisions: [],
    });

  it("is absent when no agent reported any: a failure before the first reply used no known amount", () => {
    const entry = report(attempt([undefined, undefined]));
    expect(entry).not.toHaveProperty("usage");
    expect(markdown(entry)).not.toContain("Usage:");
    expect(report(attempt([]))).not.toHaveProperty("usage");
  });

  it("is zero when an agent reported zero", () => {
    const entry = report(attempt([tokens(0)]));
    expect(entry.usage).toEqual(tokens(0));
    expect(markdown(entry)).toContain("Usage: ↑0 ↓0");
  });

  it("sums the agents that reported, beside ones that did not", () => {
    const entry = report(attempt([tokens(40), undefined, tokens(2)]));
    expect(entry.usage).toEqual(tokens(42));
    expect(markdown(entry)).toContain("Usage: ↑42 ↓0");
  });

  it("counts a session once however often the journals refer to it, and only what they refer to", () => {
    const directory = attempt([tokens(40), tokens(2)]);
    const [first] = fs
      .readdirSync(logsOf(directory))
      .map((name) => name.replace(/\.jsonl$/, ""))
      .sort();
    // A resumed run's journal names the first session again.
    refer(directory, "20260901-100500-objective-loop-bbbbbb", [
      first ?? "",
      "20260901-100009-implement-missing",
    ]);
    // Another attempt's child, and the session's own recording, share the
    // log root; neither is this attempt's spend.
    record(directory, 7, tokens(1000));
    const main = record(directory, 8, tokens(5000), {
      agent: "session",
      session: { id: "pi-1", reason: "startup" },
    });
    expect(report(directory).usage).toEqual(tokens(42));
    // Even a journal that named the main recording would not count it.
    refer(directory, "20260901-100900-objective-loop-cccccc", [main]);
    expect(report(directory).usage).toEqual(tokens(42));
    // The directory the format before this one recorded into is never read.
    fs.mkdirSync(path.join(directory, "agents"));
    fs.writeFileSync(
      path.join(directory, "agents", "old.json"),
      JSON.stringify({ id: "old", usage: { ...tokens(9), cost: 1 } }),
    );
    expect(report(directory).usage).toEqual(tokens(42));
    // Without a log root nothing is known, which is not zero.
    expect(
      phaseReport(phase(1), [], directory, undefined, undefined),
    ).not.toHaveProperty("usage");
  });
});

describe("the rows an attempt freezes", () => {
  /** Writes the repository's `/orca config` settings, as the menu stores them. */
  const configure = (s: Setup, values: Record<string, string>) => {
    const directory = path.join(s.repo.root, ".orca", "configs");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "orca.json"), JSON.stringify(values));
  };
  /** The rows the latest attempt of `phase` froze. */
  const frozen = (s: Setup, phase: string) =>
    JSON.parse(
      fs.readFileSync(
        path.join(latestAttempt(s.repo, s.key, phase) ?? "", "manifest.json"),
        "utf8",
      ),
    ).options.models;
  /** The harness, model and thinking level each request of `stage` ran on. */
  const ranOn = (requests: StageScriptRequest[]) =>
    requests.map(({ options: { harness, model, thinking } }) => ({
      harness,
      model,
      thinking,
    }));
  const MIXED = {
    "implement.model": "fake/other",
    "implement.thinking": "high",
    "code-review.harness": "scripted",
    "code-review.model": "large",
    "code-review.thinking": "low",
  };
  const CHANGED = {
    "implement.thinking": "low",
    "code-review.harness": "pi",
    "code-review.model": "fake/other",
    "code-review.thinking": "xhigh",
    "verify.harness": "scripted",
  };
  const pi = (model: string, thinking: string) => ({
    harness: "pi",
    model,
    thinking,
  });
  const scriptedLarge = {
    harness: "scripted",
    model: "large",
    thinking: "low",
  };

  it("resumes an interrupted phase on the rows it saved, and starts the next on the settings as they are then", async () => {
    const { agent, calls, interrupt } = interruptAt("code-review");
    const s = await setup(agent);
    configure(s, MIXED);
    const checked: unknown[] = [];
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight: async (_ctx, manifest) => {
        checked.push(manifest.options.models);
      },
    });
    await interrupt(executor.start(s.ctx, s.repo, s.key));
    expect(s.state("P1")?.state).toBe("active");
    // Exactly the rows a phase can use, each with its harness, and concrete.
    // No `repair` row: the fix turns continue the implementer's session.
    const saved = {
      implement: pi("fake/other", "high"),
      "code-review": scriptedLarge,
    };
    expect(frozen(s, "P1")).toEqual(saved);

    configure(s, CHANGED);
    checked.length = 0;
    const resumed = await executor.start(s.ctx, s.repo, s.key, {
      resume: true,
    });
    expect((await resumed.done).done).toEqual(["P1", "P2"]);
    // The preflight of the resumed attempt checked what it saved, not the
    // settings; P2 and final acceptance were checked as they started.
    expect(checked[0]).toEqual(saved);
    expect(latestAttempt(s.repo, s.key, "P1")).toMatch(/loop\/P1\/1$/);
    expect(frozen(s, "P1")).toEqual(saved);
    expect(ranOn(calls("code-review", "P1"))).toEqual([
      scriptedLarge,
      scriptedLarge,
    ]);
    // A fresh attempt picks the change up.
    const changed = {
      implement: pi("fake/model", "low"),
      "code-review": pi("fake/other", "xhigh"),
    };
    expect(frozen(s, "P2")).toEqual(changed);
    expect(ranOn(calls("implement", "P2"))).toEqual([changed.implement]);
    expect(ranOn(calls("code-review", "P2"))).toEqual([changed["code-review"]]);
    // Final acceptance froze its verifier and the baseline reviewer only.
    expect(checked.at(-1)).toEqual({
      "code-review": changed["code-review"],
      verify: { harness: "scripted", model: "small", thinking: "off" },
    });
    expect(ranOn(calls("verify"))).toEqual([
      { harness: "scripted", model: "small", thinking: "off" },
    ]);
  });

  it("compares a baseline on the reviewer the attempt saved, whatever the settings say since", async () => {
    const { agent } = scripted({
      hook: (request, context) => {
        // The settings change while P2's attempt is running.
        if (
          request.stage === "implement" &&
          (context.item as { id: string }).id === "P2"
        )
          configure(s, CHANGED);
        return request.stage === "repair"
          ? {
              message: "feat: unchanged",
              summary:
                "Nothing to repair.\nRed at base: lint — exits 1 on every tree, this one's parent included",
              status: "done",
              questions: [],
              declines: [],
              readings: [],
            }
          : undefined;
      },
    });
    const s = await setup(agent, {
      lint: 'echo old; echo "time $RANDOM$RANDOM$RANDOM"; exit 1',
    });
    configure(s, MIXED);
    s.judge.choose = answer((_title, ids) =>
      ids.find((id) => id === "baseline"),
    );
    s.judge.why = "The existing failure";
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    const comparisons = vi
      .mocked(agent)
      .mock.calls.map(([request]) => request)
      .filter((request) =>
        request.prompt.includes("Compare the failing command"),
      );
    const of = (phase: string) =>
      ranOn(
        comparisons.filter(
          (request) => request.options.subject?.phase === phase,
        ),
      );
    // P2's attempt started before the change: its comparison ran on the
    // reviewer it froze, though the snapshot was made after the change.
    expect(of("P1")).toEqual([scriptedLarge]);
    expect(of("P2")).toEqual([scriptedLarge]);
    // Final acceptance started after it, and froze the new reviewer.
    expect(of("final")).toEqual([pi("fake/other", "xhigh")]);
    expect(comparisons).toHaveLength(3);
  });

  it("builds the fix phase of a loop that starts at final acceptance on the implement row", async () => {
    const { agent, calls } = scripted({
      hook: (request, context) => {
        if (request.stage !== "implement") return undefined;
        const item = context.item as { id: string; title: string };
        const cwd = request.options.cwd as string;
        if (item.id === "P1") return undefined;
        // P2 breaks what P1 delivered; the fix phase restores it.
        if (item.id === "P2") {
          fs.rmSync(path.join(cwd, "a.txt"));
          fs.writeFileSync(path.join(cwd, "b.txt"), "P2\n");
          // And meanwhile the verify row moves to a harness with no
          // default model.
          configure(s, { ...MIXED, "verify.harness": "bare" });
        } else fs.writeFileSync(path.join(cwd, "a.txt"), "restored\n");
        return {
          message: `feat: ${item.title}`,
          summary: "Wrote it",
          status: "done",
          questions: [],
          declines: [],
          readings: [],
        };
      },
    });
    const s = await setup(agent);
    configure(s, MIXED);
    // Both phases build; by then the verify row cannot run, and final
    // acceptance does not start.
    const first = await run(s);
    expect(first.outcome).toMatchObject({
      done: ["P1", "P2"],
      reason:
        "Final acceptance did not start: No verify model on bare: choose one with /orca config. The next /obj start runs it",
      level: "error",
    });
    expect(calls("verify")).toHaveLength(0);
    expect(loadRecords(s.repo, s.key).verification.pending).toBe(true);

    configure(s, {
      ...MIXED,
      "verify.harness": "scripted",
      "verify.model": "large",
    });
    // This loop starts at final acceptance: it needs no implement row until
    // the acceptance fails and adds a fix phase.
    const { outcome } = await run(s);
    expect(outcome).toMatchObject({
      done: ["P3"],
      reason: "Every phase is done and final acceptance passed",
    });
    expect(s.state("P3")).toMatchObject({ state: "done", source: "verify" });
    // The fix phase runs on the implement row, not the verifier's.
    expect(frozen(s, "P3")).toEqual({
      implement: pi("fake/other", "high"),
      "code-review": scriptedLarge,
    });
    expect(ranOn(calls("implement", "P3"))).toEqual([pi("fake/other", "high")]);
    expect(ranOn(calls("verify"))).toEqual([
      { harness: "scripted", model: "large", thinking: "off" },
      { harness: "scripted", model: "large", thinking: "off" },
    ]);
  });

  it("resolves and checks a new attempt's rows before its phase becomes active", async () => {
    const { agent, calls } = scripted({
      hook: (request, context) => {
        // While P1 builds, the implement row moves to a harness with no
        // default model.
        if (
          request.stage === "implement" &&
          (context.item as { id: string }).id === "P1"
        )
          configure(s, { "implement.harness": "bare" });
        return undefined;
      },
    });
    const s = await setup(agent);
    const { outcome } = await run(s);
    expect(outcome).toMatchObject({
      done: ["P1"],
      reason:
        "P2 did not start: No implement model on bare: choose one with /orca config",
      level: "error",
    });
    // P2 never became active and has no attempt.
    expect(s.state("P2")?.state).toBe("pending");
    expect(latestAttempt(s.repo, s.key, "P2")).toBeUndefined();
    expect(calls("implement", "P2")).toHaveLength(0);

    // The preflight stops it the same way, with the harness's own reason.
    configure(s, {});
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight: async () => {
        throw new Error(
          "Unavailable code-review harness scripted: not on PATH",
        );
      },
    });
    await expect(executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "Unavailable code-review harness scripted: not on PATH",
    );
    expect(s.state("P2")?.state).toBe("pending");
    expect(latestAttempt(s.repo, s.key, "P2")).toBeUndefined();
  });

  it("refuses to start on a row with nothing to run on, before anything is written", async () => {
    const { agent } = scripted();
    const s = await setup(agent);
    configure(s, { "code-review.harness": "bare" });
    const journaled = journalEvents(s.repo, s.key).length;
    await expect(run(s)).rejects.toThrow(
      "No code-review model on bare: choose one with /orca config",
    );
    expect(journalEvents(s.repo, s.key)).toHaveLength(journaled);
    expect(s.state("P1")?.state).toBe("pending");
    // A row no attempt of this loop uses does not stop it.
    configure(s, { "research.harness": "bare", "spec.harness": "bare" });
    expect((await run(s)).outcome.done).toEqual(["P1", "P2"]);
  });

  it.each([
    ["once the models were checked", 1],
    ["when it is reopened", 2],
  ])(
    "proves a blocked phase's contract again on the records as they are %s",
    async (_when, at) => {
      const { agent, calls } = scripted({
        review: (_key, n) => (n < 2 ? [high()] : []),
      });
      const s = await setup(agent);
      s.judge.choose = answer((_title, ids) =>
        ids.find((id) => id === "aside"),
      );
      await run(s, { until: "P1" });
      const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
      if (!open) throw new Error("missing block");
      saveDecision(s.repo, s.key, {
        ...open,
        state: "decided",
        decision: "Keep the uppercase token",
      });
      const implemented = calls("implement", "P1").length;
      // A requirement is reworded while the retry's rows are checked, by the
      // start or, once that answered, for the attempt.
      let checked = 0;
      const racing = new LoopExecutor(s.pi, {
        agent: scriptRunner(agent),
        preflight: async () => {
          if (++checked !== at) return;
          updateObjective(s.repo, s.key, {
            requirements: loadRecords(s.repo, s.key).objective.requirements.map(
              (r) => ({ ...r, text: `${r.text}, signed` }),
            ),
          });
        },
      });
      const start = racing.start(s.ctx, s.repo, s.key, { until: "P1" });
      const why = "The blocked phase's contract changed";
      if (at === 1) await expect(start).rejects.toThrow(MEANWHILE);
      else
        expect(await (await start).done).toMatchObject({
          done: [],
          reason: expect.stringContaining(why),
          level: "warning",
        });
      // Never reopened: it is proven, reopened and activated in one step.
      expect(s.state("P1")).toMatchObject({ state: "blocked" });
      expect(s.state("P1")?.retryDecision).toBeUndefined();
      expect(latestAttempt(s.repo, s.key, "P1")).toMatch(/loop\/P1\/1$/);
      expect(calls("implement", "P1")).toHaveLength(implemented);
    },
  );

  it("builds nothing on an approval whose objective changed before its first phase froze", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent, { plan: false });
    const outcome = await planApproved(
      {
        ctx: s.ctx,
        exec,
        repo: s.repo,
        scopes: new Set(),
        agent: async (r) =>
          (r.stage === "planner" ? draft() : { findings: [] }) as never,
      },
      s.key,
    );
    if (outcome.status !== "installed" || !outcome.approval)
      throw new Error("Missing approval");
    let checked = 0;
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      // The second check is P1's, after the approval was accepted.
      preflight: async () => {
        checked += 1;
        if (checked === 2)
          saveDecision(s.repo, s.key, {
            question: "Trailing newline?",
            state: "decided",
            source: "discussion",
            options: [],
            decision: "Never",
          });
      },
    });
    const loop = await executor.start(s.ctx, s.repo, s.key, {
      approval: outcome.approval,
    });
    expect(await loop.done).toMatchObject({
      done: [],
      reason: expect.stringContaining(
        "The objective changed after the build was approved, so nothing was built",
      ),
      level: "warning",
    });
    expect(s.state("P1")?.state).toBe("pending");
    expect(latestAttempt(s.repo, s.key, "P1")).toBeUndefined();
    expect(calls("implement")).toHaveLength(0);
  });

  it("retries a blocked phase of an earlier generation in a fresh attempt on the current settings", async () => {
    const { agent, calls } = scripted({
      review: (_key, n) => (n < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "aside"));
    await run(s, { until: "P1" });
    const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
    if (!open) throw new Error("missing block");
    // The blocked attempt as an earlier generation left it.
    const blocked = latestAttempt(s.repo, s.key, "P1") ?? "";
    const contract = path.join(blocked, "contract.json");
    fs.writeFileSync(
      contract,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(contract, "utf8")),
        generation: 5,
      }),
    );
    const manifest = path.join(blocked, "manifest.json");
    const { options, ...rest } = JSON.parse(fs.readFileSync(manifest, "utf8"));
    const { implement, "code-review": review } = options.models;
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        ...rest,
        options: { ...options, models: { implement, review } },
      }),
    );
    // What it wrote that nothing writes any more.
    const [entry] = events(blocked);
    for (const [type, data] of [
      ["revalidated", { key: "P1" }],
      ["user-question", { id: "q1", step: "P1/ruling/round-1" }],
      ["user-answer", { id: "q1", words: "Later", later: true }],
    ])
      fs.appendFileSync(
        path.join(blocked, "events.jsonl"),
        `${JSON.stringify({ ...entry, type, data })}\n`,
      );
    saveDecision(s.repo, s.key, {
      ...open,
      state: "decided",
      decision: "Keep the uppercase token",
    });
    configure(s, MIXED);
    const retried = await run(s, { until: "P1" });
    expect(retried.outcome.done).toEqual(["P1"]);
    expect(latestAttempt(s.repo, s.key, "P1")).toMatch(/loop\/P1\/2$/);
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(latestAttempt(s.repo, s.key, "P1") ?? "", "contract.json"),
          "utf8",
        ),
      ).generation,
    ).toBe(9);
    expect(frozen(s, "P1")).toEqual({
      implement: pi("fake/other", "high"),
      "code-review": scriptedLarge,
    });
    expect(ranOn(calls("implement", "P1")).at(-1)).toEqual(
      pi("fake/other", "high"),
    );
  });

  it("refuses to retry a blocked phase whose attempt is of another version, before anything changes", async () => {
    const { agent, calls } = scripted({
      review: (_key, n) => (n < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    s.judge.choose = answer((_title, ids) => ids.find((id) => id === "aside"));
    await run(s, { until: "P1" });
    const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
    if (!open) throw new Error("missing block");
    saveDecision(s.repo, s.key, {
      ...open,
      state: "decided",
      decision: "Keep the uppercase token",
    });
    const blocked = latestAttempt(s.repo, s.key, "P1") ?? "";
    const manifest = path.join(blocked, "manifest.json");
    const saved = JSON.parse(fs.readFileSync(manifest, "utf8"));
    const implemented = calls("implement", "P1").length;
    const journaled = journalEvents(s.repo, s.key).length;
    const refused = async (change: object | undefined, message: RegExp) => {
      fs.writeFileSync(manifest, JSON.stringify({ ...saved, ...change }));
      await expect(
        s.executor.start(s.ctx, s.repo, s.key, { until: "P1" }),
      ).rejects.toThrow(message);
      expect(s.state("P1")).toMatchObject({
        state: "blocked",
        blockedOn: open.id,
      });
      expect(latestAttempt(s.repo, s.key, "P1")).toBe(blocked);
      expect(calls("implement", "P1")).toHaveLength(implemented);
      expect(journalEvents(s.repo, s.key)).toHaveLength(journaled);
    };
    await refused(
      { version: 1 },
      /manifest\.json is a version 1 record; this Orca reads version 5 only and does not migrate/,
    );
    // Labeled this version around an older brief: named as that, too.
    await refused(
      { brief: { ...saved.brief, version: 1 } },
      /manifest\.json is a version 1 record; this Orca reads version 5 only/,
    );
    await refused(
      {
        brief: {
          ...saved.brief,
          content: { ...saved.brief.content, direction: ["Own name"] },
        },
      },
      /Corrupt or unreadable artifact .*manifest\.json/,
    );
    // Its journal is read with it.
    fs.writeFileSync(manifest, JSON.stringify(saved));
    fs.appendFileSync(
      path.join(blocked, "events.jsonl"),
      '{"version":1,"at":"2026-09-01T00:00:00.000Z","type":"final-concluded","data":{"outcome":"x"}}\n',
    );
    await refused(undefined, /events\.jsonl is a version 1 record/);
  });

  it("refuses to resume an active attempt whose journal is of another version, before anything changes", async () => {
    const { agent, calls, interrupt } = interruptAt("code-review");
    const s = await setup(agent);
    await interrupt(s.executor.start(s.ctx, s.repo, s.key));
    expect(s.state("P1")).toMatchObject({ state: "active" });
    const attempt = latestAttempt(s.repo, s.key, "P1") ?? "";
    fs.appendFileSync(
      path.join(attempt, "events.jsonl"),
      '{"version":1,"at":"2026-09-01T00:00:00.000Z","type":"final-concluded","data":{"outcome":"x"}}\n',
    );
    const journaled = journalEvents(s.repo, s.key).length;
    const reviews = calls("code-review", "P1").length;
    const adHoc = notesPhase();
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      /events\.jsonl is a version 1 record/,
    );
    // An ad-hoc phase never joins a phase being built: that one would be
    // resumed, and committed, first.
    await expect(
      s.executor.start(s.ctx, s.repo, s.key, { adHoc }),
    ).rejects.toThrow(
      "P1 is being built: resume it with /obj start and let it finish before an ad-hoc phase",
    );
    // No executor start journaled, no phase added, no step run.
    expect(journalEvents(s.repo, s.key)).toHaveLength(journaled);
    expect(loadRecords(s.repo, s.key).plan?.phases.map((p) => p.id)).toEqual([
      "P1",
      "P2",
    ]);
    expect(calls("code-review", "P1")).toHaveLength(reviews);
  });

  /** A preflight that can be held open, by the rows it is asked about. */
  const held = (hold: (rows: Record<string, unknown>) => boolean) => {
    let release: () => void = () => {};
    let waiting: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const preflight = async (
      _ctx: unknown,
      manifest: { options: { models: Record<string, unknown> } },
    ) => {
      calls += 1;
      // The first call is the loop's own, before it returns its handle.
      if (calls === 1 || !hold(manifest.options.models)) return;
      waiting();
      await gate;
    };
    return { preflight, reached, release };
  };

  it("starts no phase after a stop that arrived while its rows were being checked", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    const { preflight, reached, release } = held((rows) => "implement" in rows);
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight,
    });
    const loop = await executor.start(s.ctx, s.repo, s.key);
    await reached;
    // No workflow runs yet, so there is nothing for the stop to kill.
    loop.stop("now");
    release();
    const outcome = await loop.done;
    expect(outcome).toMatchObject({
      done: [],
      reason: "Stopped before P1 started",
    });
    expect(s.state("P1")?.state).toBe("pending");
    expect(latestAttempt(s.repo, s.key, "P1")).toBeUndefined();
    expect(calls("implement")).toHaveLength(0);
  });

  it.each([undefined, "P1"])(
    "builds the phase it gets ready and ends then, told to stop after it (%s)",
    async (named) => {
      const { agent } = scripted();
      const s = await setup(agent);
      const { preflight, reached, release } = held(
        (rows) => "implement" in rows,
      );
      let offline = true;
      const executor = new LoopExecutor(s.pi, {
        agent: scriptRunner(agent),
        pause: async (_ms, signal) => signal.throwIfAborted(),
        preflight: async (ctx, manifest) => {
          await preflight(ctx, manifest);
          if (!executor.active.size || !offline) return;
          offline = false;
          throw new AgentOutage("OAuth refresh failed", "doubtful");
        },
      });
      const loop = await executor.start(s.ctx, s.repo, s.key);
      await reached;
      loop.stop("after", named);
      release();
      expect(await loop.done).toMatchObject({
        done: ["P1"],
        reason: "Stopped after P1",
      });
      expect(offline).toBe(false);
      expect(s.state("P2")?.state).toBe("pending");
    },
  );

  it("builds no other phase for the one it was to stop after, when the plan changed meanwhile", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    const { preflight, reached, release } = held((rows) => "implement" in rows);
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight,
    });
    const loop = await executor.start(s.ctx, s.repo, s.key);
    await reached;
    loop.stop("after", "P1");
    // It goes before P1.
    addAdHocPhase(s.repo, s.key, {
      title: "First",
      goal: "First",
      acceptance: [{ id: "first", command: "true", args: [], timeout: 10000 }],
      design: [],
    });
    release();
    expect(await loop.done).toMatchObject({
      done: [],
      reason: "Stopped before P1 started",
    });
    expect(calls("implement")).toHaveLength(0);
  });

  it("starts no final acceptance after a stop that arrived while its rows were being checked", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    const { preflight, reached, release } = held(
      (rows) => "verify" in rows && !("implement" in rows),
    );
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight,
    });
    const loop = await executor.start(s.ctx, s.repo, s.key);
    await reached;
    // Not said to run yet: a stop here, of either kind, ends with none.
    expect(loop.accepting()).toBe(false);
    loop.stop("after");
    release();
    const outcome = await loop.done;
    expect(outcome).toMatchObject({
      done: ["P1", "P2"],
      reason: "Stopped before final acceptance; the next /obj start runs it",
    });
    expect(calls("verify")).toHaveLength(0);
    expect(fs.existsSync(path.join(loopDir(s.repo, s.key), "final"))).toBe(
      false,
    );
    expect(loadRecords(s.repo, s.key).verification.pending).toBe(true);
  });

  /**
   * A branch verified once, advanced by a commit, and verified again on
   * request (`finalOnly`, as `/git pr create` asks), with that verification
   * interrupted at its verifier: nothing in the records says one is pending.
   */
  const interruptedReverification = async () => {
    const { agent, calls, interrupt } = interruptAt("verify");
    const s = await setup(agent);
    configure(s, MIXED);
    expect((await run(s)).outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    fs.writeFileSync(path.join(s.worktree, "notes.txt"), "later\n");
    git(s.worktree, "add", "notes.txt");
    git(s.worktree, "commit", "-m", "docs: notes");
    expect(loadRecords(s.repo, s.key).verification.pending).toBe(false);
    // The pass of the tip before says nothing of this one.
    const outcome = await interrupt(
      s.executor.start(s.ctx, s.repo, s.key, {
        finalOnly: true,
        resume: true,
      }),
    );
    expect(outcome.reason).toMatch(/^Stopped during final acceptance/);
    expect(outcome.ended).toEqual({
      says: "Stopped in the final acceptance",
      level: "warning",
    });
    expect(lastWords(s)).toContain(outcome.reason);
    const directory = path.join(
      loopDir(s.repo, s.key),
      "final",
      fs
        .readdirSync(path.join(loopDir(s.repo, s.key), "final"))
        .find((name) =>
          name.startsWith(git(s.worktree, "rev-parse", "HEAD").slice(0, 12)),
        ) ?? "",
    );
    return { s, agent, calls, directory };
  };
  const finalRows = {
    "code-review": scriptedLarge,
    verify: pi("fake/model", "off"),
  };

  it("resumes a requested verification on the rows it saved, though no verification is recorded as pending", async () => {
    const { s, agent, calls, directory } = await interruptedReverification();
    expect(fs.existsSync(path.join(directory, "manifest.json"))).toBe(true);
    // The settings can no longer start a verification at all.
    configure(s, { "verify.harness": "bare", "code-review.harness": "bare" });
    const checked: unknown[] = [];
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight: async (_ctx, manifest) => {
        checked.push(manifest.options.models);
      },
    });
    const resumed = await executor.start(s.ctx, s.repo, s.key, {
      finalOnly: true,
      resume: true,
    });
    expect((await resumed.done).reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(checked).toEqual([finalRows]);
    expect(ranOn(calls("verify")).at(-1)).toEqual(finalRows.verify);
  });

  it("refuses a requested verification's older attempt before anything is written", async () => {
    const { s, directory } = await interruptedReverification();
    const file = path.join(directory, "contract.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(file, "utf8")),
        generation: 1,
      }),
    );
    const journaled = journalEvents(s.repo, s.key).length;
    await expect(
      s.executor.start(s.ctx, s.repo, s.key, { finalOnly: true, resume: true }),
    ).rejects.toThrow(/started by an older Orca.*2d7f11c/);
    expect(journalEvents(s.repo, s.key)).toHaveLength(journaled);
  });

  it("reads an attempt interrupted before its first step as this build's, and resumes it", async () => {
    // `.orca/setup` hangs while a flag file exists, which P2 raises: final
    // acceptance is stopped inside its provisioning, before its contract's
    // spec is written.
    const flags = fs.mkdtempSync(path.join(os.tmpdir(), "orca-setup-"));
    cleanups.push(() => fs.rmSync(flags, { recursive: true, force: true }));
    const block = path.join(flags, "block");
    const started = path.join(flags, "started");
    const { agent, calls } = scripted({
      hook: (request, context) => {
        if (
          request.stage === "implement" &&
          (context.item as { id: string }).id === "P2"
        )
          fs.writeFileSync(block, "");
        return undefined;
      },
    });
    const s = await setup(agent);
    fs.mkdirSync(path.join(s.repo.root, ".orca"), { recursive: true });
    fs.writeFileSync(
      path.join(s.repo.root, ".orca", "setup"),
      `#!/bin/sh\nif [ -f "${block}" ]; then : > "${started}"; while [ -f "${block}" ]; do sleep 0.05; done; fi\n`,
      { mode: 0o755 },
    );
    const loop = await s.executor.start(s.ctx, s.repo, s.key);
    await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), {
      interval: 50,
    });
    loop.stop("now");
    expect((await loop.done).reason).toMatch(
      /^Stopped during final acceptance/,
    );
    const final = path.join(loopDir(s.repo, s.key), "final");
    const directory = path.join(final, fs.readdirSync(final)[0] ?? "");
    // The whole contract was durable before the manifest: the spec, and
    // the intent it was frozen from beside the manifest's brief.
    expect(
      JSON.parse(
        fs.readFileSync(path.join(directory, "contract.json"), "utf8"),
      ),
    ).toEqual({
      generation: 9,
      once: true,
      spec: expect.anything(),
      item: null,
      intent: expect.any(String),
    });
    expect(fs.existsSync(path.join(directory, "manifest.json"))).toBe(true);
    expect(calls("verify")).toHaveLength(0);

    fs.rmSync(block);
    const resumed = await run(s, { resume: true });
    expect(resumed.outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(
      JSON.parse(
        fs.readFileSync(path.join(directory, "contract.json"), "utf8"),
      ),
    ).toMatchObject({ generation: 9, spec: expect.anything() });
    expect(fs.readdirSync(final)).toHaveLength(1);
  });

  it("does not resume a final acceptance interrupted in its provisioning once the spec changed", async () => {
    const flags = fs.mkdtempSync(path.join(os.tmpdir(), "orca-setup-"));
    cleanups.push(() => fs.rmSync(flags, { recursive: true, force: true }));
    const block = path.join(flags, "block");
    const started = path.join(flags, "started");
    const { agent, calls } = scripted({
      hook: (request, context) => {
        if (
          request.stage === "implement" &&
          (context.item as { id: string }).id === "P2"
        )
          fs.writeFileSync(block, "");
        return undefined;
      },
    });
    const s = await setup(agent);
    fs.mkdirSync(path.join(s.repo.root, ".orca"), { recursive: true });
    fs.writeFileSync(
      path.join(s.repo.root, ".orca", "setup"),
      `#!/bin/sh\nif [ -f "${block}" ]; then : > "${started}"; while [ -f "${block}" ]; do sleep 0.05; done; fi\n`,
      { mode: 0o755 },
    );
    const loop = await s.executor.start(s.ctx, s.repo, s.key);
    await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), {
      interval: 50,
    });
    loop.stop("now");
    await loop.done;
    updateObjective(s.repo, s.key, {
      design: [
        { id: "G7", title: "Own name", text: "Each file names its path" },
      ],
    });
    fs.rmSync(block);
    expect((await run(s, { resume: true })).outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    // A new attempt: brief and spec are both of the design as it is.
    expect(
      fs.readdirSync(path.join(loopDir(s.repo, s.key), "final")),
    ).toHaveLength(2);
    expect(calls("verify")).toHaveLength(1);
    expect(calls("verify")[0].prompt).toContain("Each file names its path");
    expect(calls("verify")[0].prompt).not.toContain("Each file names itself");
  });

  it.each(["phase", "final"] as const)(
    "refuses a saved %s attempt that did not freeze its rows, before its preflight and any write",
    async (kind) => {
      let loop: ActiveLoop | undefined;
      let stopped = false;
      const { agent, calls } = scripted({
        hook: (request) => {
          if (
            request.stage === (kind === "phase" ? "code-review" : "verify") &&
            !stopped
          ) {
            stopped = true;
            loop?.stop("now");
            throw new Error("killed");
          }
          return undefined;
        },
      });
      const s = await setup(agent);
      loop = await s.executor.start(s.ctx, s.repo, s.key);
      await loop.done;
      const final = path.join(loopDir(s.repo, s.key), "final");
      const directory =
        kind === "phase"
          ? (latestAttempt(s.repo, s.key, "P1") ?? "")
          : path.join(final, fs.readdirSync(final)[0] ?? "");
      // The reviewer's row is gone from the manifest, which still parses.
      const file = path.join(directory, "manifest.json");
      const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
      delete manifest.options.models["code-review"];
      fs.writeFileSync(file, JSON.stringify(manifest));
      const preflight = vi.fn(async () => {});
      const executor = new LoopExecutor(s.pi, {
        agent: scriptRunner(agent),
        preflight,
      });
      const before = events(directory).length;
      const journaled = journalEvents(s.repo, s.key).length;
      const asked = calls(kind === "phase" ? "implement" : "verify").length;
      await expect(
        executor.start(s.ctx, s.repo, s.key, { resume: true }),
      ).rejects.toThrow(
        kind === "phase"
          ? /Corrupt attempt .*: it froze the rows implement, not implement, code-review/
          : /Corrupt attempt .*: it froze the rows verify, not code-review, verify/,
      );
      expect(preflight).not.toHaveBeenCalled();
      expect(events(directory)).toHaveLength(before);
      expect(journalEvents(s.repo, s.key)).toHaveLength(journaled);
      expect(calls(kind === "phase" ? "implement" : "verify")).toHaveLength(
        asked,
      );
    },
  );

  it("resumes a saved attempt, and still refuses an older one, when the settings file cannot be read", async () => {
    const { agent, interrupt } = interruptAt("code-review");
    const s = await setup(agent);
    configure(s, MIXED);
    await interrupt(s.executor.start(s.ctx, s.repo, s.key));
    // A directory where the settings file was: every read of it throws.
    const settings = path.join(s.repo.root, ".orca", "configs", "orca.json");
    fs.rmSync(settings);
    fs.mkdirSync(settings);
    const contract = path.join(
      latestAttempt(s.repo, s.key, "P1") ?? "",
      "contract.json",
    );
    const saved = fs.readFileSync(contract, "utf8");
    fs.writeFileSync(
      contract,
      JSON.stringify({ ...JSON.parse(saved), generation: 1 }),
    );
    await expect(run(s, { resume: true, until: "P1" })).rejects.toThrow(
      /started by an older Orca.*2d7f11c/,
    );
    fs.writeFileSync(contract, saved);
    const resumed = await run(s, { resume: true, until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    expect(frozen(s, "P1")["code-review"]).toEqual(scriptedLarge);
  });
});

describe("a phase's implementer session", () => {
  /** One prompt a scripted pi child was sent. */
  interface SentTurn {
    /** Which session took it, in the order sessions opened. */
    session: number;
    /** Its position in that session, from 1. */
    n: number;
    kind: "implement" | "repair";
    phase: string;
    prompt: string;
    cwd: string;
  }
  /** What the implementer does with a turn: its answer's fields, or how pi fails it. */
  type Said = { fields?: Record<string, unknown> } & Pick<
    RpcTurn,
    "before" | "events" | "exit" | "hang"
  >;
  const FILES: Record<string, string> = { P1: "a.txt", P2: "b.txt" };
  const write = (turn: SentTurn, line: string) =>
    fs.writeFileSync(path.join(turn.cwd, FILES[turn.phase] ?? "a.txt"), line);
  /**
   * A loop whose implementer sessions are real ones on scripted
   * `pi --mode rpc` children, each prompt answered by `implementer`; the
   * one-shot stages (review, verify) answer from `script`.
   */
  async function sessions(
    implementer: (turn: SentTurn) => Said | undefined,
    script: Parameters<typeof scripted>[0] = {},
    options: Parameters<typeof setup>[1] & {
      /** No process group ever goes: each wait for one fails with this. */
      stuck?: Error;
      /** What happens while a build waits for the provider. */
      paused?: (
        children: RpcChild[],
        signal: AbortSignal,
      ) => void | Promise<void>;
    } = {},
  ) {
    const sent: SentTurn[] = [];
    const rpc = rpcSpawn((prompt, n, child) => {
      const head = /^# (Implement phase|Repair work item) (\S+):/.exec(prompt);
      // One that lost its provider is asked to finish the turn it had.
      const last = prompt.startsWith("The connection to the model's provider")
        ? sent.at(-1)
        : undefined;
      if (!head && !last)
        throw new Error(`Unexpected prompt: ${prompt.slice(0, 80)}`);
      const turn: SentTurn = {
        session: rpc.children.indexOf(child),
        n,
        kind:
          last?.kind ??
          (head?.[1] === "Implement phase" ? "implement" : "repair"),
        phase: last?.phase ?? head?.[2] ?? "",
        prompt,
        cwd: child.options.cwd,
      };
      sent.push(turn);
      const said = implementer(turn);
      if (said === undefined) write(turn, `${turn.phase}\n`);
      const { fields, ...how } = said ?? {};
      return {
        ...how,
        text: JSON.stringify({
          message: `feat: ${turn.phase}`,
          summary: "Did it",
          status: "done",
          questions: [],
          declines: [],
          readings: [],
          ...fields,
        }),
      };
    });
    scriptedPi.spawn = options.stuck
      ? stuckSystem(rpc.spawn, options.stuck)
      : rpc.spawn;
    cleanups.push(() => {
      scriptedPi.spawn = undefined;
    });
    const oneShots = scripted(script);
    const s = await setup(oneShots.agent, options);
    const logs = await refreshLogRoot(exec, s.worktree);
    // The session's own stage runner opens the sessions, as in production.
    const executor = () => {
      const agent = scriptRunner(oneShots.agent);
      agent.open = (request) => {
        const open = stageRunner(s.ctx).open;
        if (!open) throw new Error("the stage runner opens no session");
        return open(request);
      };
      return new LoopExecutor(s.pi, {
        decisions: s.decisions,
        agent,
        pause: async (_ms, signal) => options.paused?.(rpc.children, signal),
        preflight: async () => {},
      });
    };
    const attempt = (phase: string) =>
      latestAttempt(s.repo, s.key, phase) ?? "";
    /** The recording of the `index`-th session `phase`'s attempt names. */
    const records = (phase: string, index = 0) => {
      const id = attemptSessions(attempt(phase))[index];
      return fs
        .readFileSync(path.join(logs, `${id}.jsonl`), "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    };
    const prompts = (session: number) =>
      sent.filter((turn) => turn.session === session);
    return {
      s,
      rpc,
      sent,
      logs,
      executor,
      attempt,
      records,
      prompts,
      calls: oneShots.calls,
    };
  }
  const start = async (
    f: Awaited<ReturnType<typeof sessions>>,
    options = {},
    executor = f.executor(),
  ) => {
    const loop = await executor.start(f.s.ctx, f.s.repo, f.s.key, options);
    return { loop, outcome: await loop.done };
  };
  const preCommit = (s: Setup, script: string) => {
    const hooks = path.join(
      git(
        s.worktree,
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ),
      "hooks",
    );
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, "pre-commit"), `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    });
  };

  it("sends the findings, the answers to its questions and a hook's refusal to the one open session, whose recording holds every turn", async () => {
    const f = await sessions(
      (turn) => {
        if (turn.n === 1) {
          write(turn, "half\n");
          return {
            fields: {
              summary: "Wrote half of a.txt",
              status: "needs_input",
              questions: ["Upper or lower case?"],
            },
          };
        }
        // The pre-commit hook refuses `bad`, which only the last turn removes.
        write(turn, turn.n === 4 ? "good\n" : `bad ${turn.n}\n`);
        return {};
      },
      { review: (_key, round) => (round === 0 ? [high()] : []) },
    );
    preCommit(
      f.s,
      'if grep -q bad a.txt 2>/dev/null; then echo "lint: a.txt holds bad"; exit 1; fi',
    );
    f.s.judge.choose = async () => "Lower";
    const { outcome } = await start(f, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(git(f.s.worktree, "show", `${f.s.state("P1")?.commit}:a.txt`)).toBe(
      "good",
    );

    // One process took the implement turn, its answer turn, the review's
    // findings and the hook's refusal.
    expect(f.rpc.children).toHaveLength(1);
    const [child] = f.rpc.children;
    expect(child.commands).toMatchObject([
      { id: "turn-1", type: "prompt" },
      { id: "turn-2", type: "prompt" },
      { id: "turn-3", type: "prompt" },
      { id: "turn-4", type: "prompt" },
    ]);
    expect(f.sent.map((turn) => turn.kind)).toEqual([
      "implement",
      "implement",
      "repair",
      "repair",
    ]);
    const [, answered, findings, refusal] = f.sent.map((turn) => turn.prompt);
    expect(answered).toContain("- Upper or lower case? → Lower");
    expect(answered).toContain("What it said it had done: Wrote half of a.txt");
    // A findings turn opens with the rules the repair agent used to carry,
    // and leaves out the contract the session already holds.
    expect(findings).toContain(findingsTurnRules);
    expect(findings).toContain("- F1 (high, open) at a.txt:1");
    expect(findings).not.toContain("## Yardstick");
    expect(findings).not.toContain("## Resuming this phase");
    // The answer binds the fix turns too.
    expect(findings).toContain("- Upper or lower case? → Lower");
    expect(refusal).toContain(findingsTurnRules);
    expect(refusal).toContain("### commit-hook: FAILED");
    expect(refusal).toContain("lint: a.txt holds bad");
    // Every review is a fresh one-shot agent; the session ends with the phase.
    expect(f.calls("code-review", "P1")).toHaveLength(3);
    expect(child.protocol.ended).toBe(true);
    expect(child.signals).toEqual([]);

    // Each turn is journaled under its own step id.
    expect(
      events(f.attempt("P1"))
        .filter((e) => e.type === "stage-completed")
        .map((e) => (e.data as { key: string }).key)
        .filter((key) => !key.includes("/review/")),
    ).toEqual([
      "P1/implement",
      "P1/implement/answer-1",
      "P1/repair/round-1",
      "P1/repair/commit-1",
    ]);
    // One session, journaled once, on the implement row.
    expect(attemptSessions(f.attempt("P1"))).toHaveLength(1);
    const records = f.records("P1");
    expect(records[0]).toMatchObject({
      type: "session.start",
      agent: "orca-implement",
      harness: "pi",
      model: "fake/model",
      phase: "P1",
      objective: f.s.key,
    });
    const inputs = records.filter((r) => r.type === "session.input");
    expect(inputs.map((r) => r.prompt)).toEqual(
      f.sent.map((turn) => turn.prompt),
    );
    // The one schema is on the first input, and has `declines`.
    expect(inputs[0]).toMatchObject({
      schema: { properties: { declines: expect.anything() } },
    });
    expect(inputs.slice(1).every((r) => r.schema === undefined)).toBe(true);
    expect(records.filter((r) => r.type === "session.end")).toEqual([
      expect.objectContaining({ status: "completed", turns: 4 }),
    ]);
    expect(records.at(-1)?.type).toBe("session.end");
    // The report and the panel's listing count the session once, with its turns.
    const [agent] = recordedAgents(f.logs, attemptSessions(f.attempt("P1")));
    expect(agent).toMatchObject({ name: "orca-implement", turns: 4 });
    const [row] = loadReport(f.s.repo, f.s.key).phases;
    expect(row).toMatchObject({
      id: "P1",
      rounds: 3,
      repairs: 2,
      // The one session and all four of its turns, not the fix turns alone.
      implementer: { sessions: 1, turns: 4 },
      usage: { input: 40, output: 20, cacheRead: 0, cacheWrite: 0 },
    });
    expect(
      renderReport(loadReport(f.s.repo, f.s.key), {
        objective: objective(),
        decisions: [],
      }),
    ).toContain(
      "Review rounds: 3 · fix turns: 2 · implementer: 1 session, 4 turns",
    );
  });

  it("opens a session of its own for the fix phase a failed final acceptance adds, which the footer counts", async () => {
    let footer = "";
    const f = await sessions(
      (turn) => {
        if (turn.phase === "P2") {
          // P2 deletes what P1 delivered.
          fs.rmSync(path.join(turn.cwd, "a.txt"));
          fs.writeFileSync(path.join(turn.cwd, "b.txt"), "P2\n");
          return {};
        }
        if (turn.phase === "P3") {
          fs.writeFileSync(path.join(turn.cwd, "a.txt"), "restored\n");
          return {};
        }
        return undefined;
      },
      {
        // The review of P3 lasts until the footer was drawn in it.
        hook: async (request, { item }) => {
          if (
            request.stage === "code-review" &&
            (item as { id: string }).id === "P3"
          )
            await vi.waitFor(() =>
              expect(footer).toContain("P3 of 3 code-review round 1"),
            );
          return undefined;
        },
      },
    );
    f.s.ctx.ui.setStatus = (key, text) => {
      if (key === "orca" && text) footer = text;
    };
    const { outcome } = await start(f);
    expect(outcome).toMatchObject({ done: ["P1", "P2", "P3"] });
    expect(f.s.state("P3")).toMatchObject({ state: "done", source: "verify" });

    // One session a phase, the fix phase's included, each closed with it.
    expect(f.rpc.children).toHaveLength(3);
    expect(f.sent.map((turn) => [turn.session, turn.kind, turn.phase])).toEqual(
      [
        [0, "implement", "P1"],
        [1, "implement", "P2"],
        [2, "implement", "P3"],
      ],
    );
    expect(f.rpc.children.every((child) => child.protocol.ended)).toBe(true);
    const ids = ["P1", "P2", "P3"].map(
      (phase) => attemptSessions(f.attempt(phase))[0],
    );
    expect(new Set(ids).size).toBe(3);
    // The fix phase runs on the implement row, and froze no other writer's.
    expect(f.records("P3")[0]).toMatchObject({
      agent: "orca-implement",
      model: "fake/model",
      phase: "P3",
    });
    expect(
      Object.keys(
        JSON.parse(
          fs.readFileSync(path.join(f.attempt("P3"), "manifest.json"), "utf8"),
        ).options.models,
      ),
    ).toEqual(["implement", "code-review"]);
  });

  it("makes the turn after a compaction the resume brief, in the same session", async () => {
    const f = await sessions(
      (turn) => {
        write(turn, `P1 ${turn.n}\n`);
        // The session's context is compacted while it fixes F1.
        return turn.n === 2 ? { before: piCompaction() } : {};
      },
      {
        review: (_key, round) =>
          round === 0 ? [high("F1")] : round === 1 ? [high("F2")] : [],
      },
    );
    const { outcome } = await start(f, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);

    expect(f.rpc.children).toHaveLength(1);
    const [, first, second] = f.sent.map((turn) => turn.prompt);
    // Before the compaction the session holds the phase.
    expect(first).toContain("- F1 (high, open)");
    expect(first).not.toContain("## Resuming this phase");
    // After it the phase may be a summary: the turn carries it again.
    expect(second).toContain("## Resuming this phase");
    expect(second).toContain("`git status` and `git diff HEAD`");
    expect(second).toContain("## Yardstick");
    expect(second).toContain("Goal: a.txt exists");
    expect(second).toContain("- F2 (high, open)");
    // The recording holds the notice the next turn was decided on.
    expect(
      f
        .records("P1")
        .filter((r) => r.type === "notice" && r.compaction !== undefined),
    ).toHaveLength(2);
  });

  it("opens a new session after a failed turn, whose first turn is the resume brief", async () => {
    let crashed = false;
    const f = await sessions(
      (turn) => {
        if (turn.kind === "repair" && !crashed) {
          crashed = true;
          // pi dies under the turn.
          return { exit: 1 };
        }
        write(turn, `P1 ${turn.session}.${turn.n}\n`);
        return {};
      },
      { review: (_key, round) => (round === 0 ? [high()] : []) },
    );
    const { outcome } = await start(f, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);

    // The session that built the phase ended with the turn that failed.
    expect(f.rpc.children).toHaveLength(2);
    expect(f.prompts(0).map((turn) => turn.kind)).toEqual([
      "implement",
      "repair",
    ]);
    expect(f.prompts(0)[1].prompt).not.toContain("## Resuming this phase");
    // The retry is a new session's only turn: the same findings, with the
    // phase's contract and where the work so far is.
    expect(f.prompts(1).map((turn) => turn.kind)).toEqual(["repair"]);
    const brief = f.prompts(1)[0].prompt;
    expect(brief).toContain(findingsTurnRules);
    expect(brief).toContain("## Resuming this phase");
    expect(brief).toContain("## Yardstick");
    expect(brief).toContain("- F1 (high, open) at a.txt:1");
    // Both sessions are the attempt's, each recorded as it ended.
    expect(attemptSessions(f.attempt("P1"))).toHaveLength(2);
    expect(f.records("P1", 0).at(-1)).toMatchObject({
      type: "session.end",
      status: "failed",
      turns: 2,
    });
    expect(f.records("P1", 1).at(-1)).toMatchObject({
      type: "session.end",
      status: "completed",
      turns: 1,
    });
    // The report counts both, each once, and every turn either took.
    expect(loadReport(f.s.repo, f.s.key).phases[0]).toMatchObject({
      repairs: 1,
      implementer: { sessions: 2, turns: 3 },
    });
    expect(
      events(f.attempt("P1")).filter((e) => e.type === "step-retry"),
    ).toHaveLength(1);
  });

  const unserved = [
    ...piReply("", { stopReason: "error", errorMessage: "WebSocket error" }),
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled", aborted: false },
  ];

  it("finishes in the same conversation a turn that lost its provider, however often", async () => {
    const f = await sessions((turn) => {
      write(turn, `P1 ${turn.n}\n`);
      return turn.n < 5 ? { events: unserved } : {};
    });
    const { outcome } = await start(f, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(f.rpc.children).toHaveLength(1);
    const [first, ...again] = f.sent.map(({ prompt }) => prompt);
    expect(first).toContain("# Implement phase P1");
    // The conversation has the prompt already, and is not told it again.
    expect(again).toHaveLength(4);
    for (const prompt of again)
      expect(prompt).toMatch(/^The connection .* answer as its prompt asks\.$/);
    expect(
      events(f.attempt("P1")).filter((e) => e.type === "outage"),
    ).toHaveLength(4);
    expect(
      events(f.attempt("P1")).filter((e) => e.type === "step-retry"),
    ).toEqual([]);
    // What it had written is what it went on from, and what was committed.
    expect(git(f.s.worktree, "show", "HEAD:a.txt")).toBe("P1 5");
  });

  it("gives a new session the whole prompt, and the work so far, when pi died in the wait", async () => {
    const f = await sessions(
      (turn) => {
        write(turn, `half ${turn.session}\n`);
        return turn.session === 0 ? { events: unserved } : {};
      },
      {},
      { paused: (children) => children[0].exit(1) },
    );
    const { outcome } = await start(f, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(f.rpc.children).toHaveLength(2);
    const [prompt] = f.prompts(1).map((turn) => turn.prompt);
    expect(prompt).toContain("# Implement phase P1");
    expect(prompt).toContain("Continue partial work.");
  });

  it("goes on with the implementation when the build was stopped in the wait, or in the turn after it", async () => {
    let loop: ActiveLoop | undefined;
    const f = await sessions(
      (turn) => {
        write(turn, `part ${turn.session}\n`);
        if (turn.session === 0) return { events: unserved };
        if (turn.session === 2) return {};
        loop?.stop("now");
        return { hang: true };
      },
      {},
      {
        paused: async (_children, signal) => {
          loop?.stop("now");
          signal.throwIfAborted();
        },
      },
    );
    // Each run is another executor's, over the tree the one before left.
    for (const left of ["part 0\n", "part 1\n"]) {
      loop = await f.executor().start(f.s.ctx, f.s.repo, f.s.key, {
        until: "P1",
      });
      expect((await loop.done).reason).toContain("Stopped");
      expect(fs.readFileSync(path.join(f.s.worktree, "a.txt"), "utf8")).toBe(
        left,
      );
      expect(f.calls("code-review")).toHaveLength(0);
    }
    const { outcome } = await start(f, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(f.sent.map(({ session, kind }) => [session, kind])).toEqual([
      [0, "implement"],
      [1, "implement"],
      [2, "implement"],
    ]);
    for (const { prompt } of f.sent.slice(1)) {
      expect(prompt).toContain("# Implement phase P1");
      expect(prompt).toContain("Continue partial work.");
    }
    expect(f.calls("code-review")).toHaveLength(1);
    expect(git(f.s.worktree, "show", "HEAD:a.txt")).toBe("part 2");
  });

  it.each([
    ["goes on from what a writer did", "that lost its process", true],
    ["refuses what was edited", "while no writer ran", false],
  ])("%s %s after its partial work was checked", async (_does, _when, ran) => {
    let loop: ActiveLoop | undefined;
    const f = await sessions(
      (turn) => {
        write(turn, `part ${turn.session}\n`);
        if (turn.session === 0) return { events: unserved };
        if (turn.session === 2) return {};
        // The process dies here: what its orderly stop tells is taken back.
        // Its lock would be stale, but the process of the test lives.
        fs.cpSync(f.attempt("P1"), dead, {
          recursive: true,
          filter: (file) => path.basename(file) !== "owner",
        });
        loop?.stop("now");
        return { hang: true };
      },
      {},
      {
        paused: async (_children, signal) => {
          loop?.stop("now");
          signal.throwIfAborted();
        },
      },
    );
    const dead = path.join(f.s.repo.storage, "dead");
    const build = async () => {
      loop = await f.executor().start(f.s.ctx, f.s.repo, f.s.key, {
        until: "P1",
      });
      return loop.done;
    };
    expect((await build()).reason).toContain("Stopped");
    if (ran) {
      await build();
      const attempt = f.attempt("P1");
      fs.rmSync(attempt, { recursive: true });
      fs.renameSync(dead, attempt);
      expect(events(attempt).at(-1)?.type).toBe("stage");
      expect((await build()).done).toEqual(["P1"]);
      expect(f.prompts(2)[0].prompt).toContain("Continue partial work.");
      expect(f.calls("code-review")).toHaveLength(1);
    } else {
      fs.writeFileSync(path.join(f.s.worktree, "a.txt"), "mine\n");
      await expect(build()).rejects.toThrow("Edits changed");
      expect(f.sent).toHaveLength(1);
    }
  });

  it("opens a new session, without spending a retry, when pi died while the review ran", async () => {
    let crashed = false;
    const f = await sessions(
      (turn) => {
        write(turn, `P1 ${turn.session}.${turn.n}\n`);
        return {};
      },
      {
        review: (_key, round) => (round === 0 ? [high()] : []),
        hook: (request) => {
          // The implementer's process dies while it is asked nothing.
          if (request.stage === "code-review" && !crashed) {
            crashed = true;
            f.rpc.children[0].exit(1);
          }
          return undefined;
        },
      },
    );
    const { outcome } = await start(f, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);

    // The dead session was sent nothing more, and is not called completed.
    expect(f.rpc.children).toHaveLength(2);
    expect(f.prompts(0).map((turn) => turn.kind)).toEqual(["implement"]);
    expect(f.records("P1", 0).at(-1)).toMatchObject({
      type: "session.end",
      status: "failed",
      exitCode: 1,
      error: "pi exited with status 1",
      turns: 1,
    });
    // The findings went to a new session as its resume brief, first time.
    expect(f.prompts(1).map((turn) => turn.kind)).toEqual(["repair"]);
    expect(f.prompts(1)[0].prompt).toContain("## Resuming this phase");
    expect(f.prompts(1)[0].prompt).toContain("- F1 (high, open) at a.txt:1");
    expect(
      events(f.attempt("P1")).filter((e) => e.type === "step-retry"),
    ).toEqual([]);
    expect(loadReport(f.s.repo, f.s.key).phases[0]).toMatchObject({
      implementer: { sessions: 2, turns: 2 },
    });
  });

  it("launches no other writer when a failed turn's process group would not go", async () => {
    const stuck = new ManualRecovery("child process group 7000 still exists");
    const f = await sessions(
      (turn) => {
        write(turn, "half\n");
        // pi dies under the turn, and something of its group survives.
        return { exit: 1 };
      },
      {},
      { stuck },
    );
    const { outcome } = await start(f, { until: "P1" });
    expect(outcome.done).toEqual([]);
    expect(outcome.reason).toContain("child process group 7000 still exists");
    // Not a failed turn to retry: no second session beside the survivor.
    expect(f.rpc.children).toHaveLength(1);
    expect(f.sent).toHaveLength(1);
    expect(
      events(f.attempt("P1")).filter((e) => e.type === "step-retry"),
    ).toEqual([]);
    expect(f.s.state("P1")?.state).not.toBe("done");
  });

  it("hands the turn after a rejected dispute the round's failed checks and standing declines again, compaction or not", async () => {
    const medium = { ...high("F2"), severity: "medium" as const };
    const f = await sessions(
      (turn) => {
        if (turn.kind === "implement") {
          write(turn, "first\n");
          return {};
        }
        if (turn.n === 2) {
          // Fixes nothing, disputes F1, declines F2, and is compacted.
          write(turn, "second\n");
          return {
            before: piCompaction(),
            fields: {
              declines: [
                { finding: "F1", reason: "It is right" },
                { finding: "F2", reason: "Out of the phase" },
              ],
            },
          };
        }
        write(turn, "fixed\n");
        return {};
      },
      { review: (_key, round) => (round === 0 ? [high(), medium] : []) },
      {
        lint: 'grep -q fixed a.txt || { echo "lint: a.txt is not fixed"; exit 1; }',
      },
    );
    f.s.judge.choose = answer(
      (_title, ids) => ids.find((id) => id === "fix") ?? ids[0],
    );
    f.s.judge.why = "The requirement names it";
    const { outcome } = await start(f, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);

    expect(f.rpc.children).toHaveLength(1);
    expect(f.sent.map((turn) => turn.kind)).toEqual([
      "implement",
      "repair",
      "repair",
    ]);
    const [, round, fix] = f.sent.map((turn) => turn.prompt);
    expect(round).toContain("## Failed checks");
    expect(round).not.toContain("## Following the fix turn before this one");
    // The turn before was compacted: this one is the resume brief, and it
    // holds the whole round, not the rejected finding alone.
    expect(fix).toContain("## Resuming this phase");
    expect(fix).toContain("## Yardstick");
    expect(fix).toContain("## Following the fix turn before this one");
    expect(fix).toContain("## Sent back to be fixed");
    expect(fix).toContain("F1: The requirement names it");
    expect(fix).toContain("- F1 (high, open) at a.txt:1");
    expect(fix).toContain("- F2 (medium, open) at a.txt:1");
    expect(fix).toContain("## Failed checks");
    expect(fix).toContain("lint: a.txt is not fixed");
    expect(fix).toContain("## Declined by the fix turn before this one");
    expect(fix).toContain("F2: Out of the phase");
    expect(fix).not.toContain("F1: It is right");
    // Its step is the dispute's own, journaled as before.
    expect(
      events(f.attempt("P1"))
        .filter((e) => e.type === "stage-completed")
        .map((e) => (e.data as { key: string }).key)
        .filter((key) => key.includes("/repair/")),
    ).toEqual(["P1/repair/round-1", "P1/repair/round-1-fix"]);
  });

  it("resumes a phase stopped mid-turn in a new session, from the resume brief and the journal", async () => {
    let loop: ActiveLoop | undefined;
    let stopped = false;
    const f = await sessions(
      (turn) => {
        if (turn.kind === "repair" && !stopped) {
          stopped = true;
          // The session instance goes away under the turn, as on a reload.
          loop?.stop("now");
          return { hang: true };
        }
        write(turn, `P1 ${turn.session}.${turn.n}\n`);
        return {};
      },
      { review: (_key, round) => (round === 0 ? [high()] : []) },
    );
    loop = await f.executor().start(f.s.ctx, f.s.repo, f.s.key);
    await loop.done;
    expect(f.s.state("P1")?.state).toBe("active");
    // The turn was aborted and its session ended with it.
    const [first] = f.rpc.children;
    expect(first.commands.at(-1)).toEqual({ type: "abort" });
    expect(f.records("P1").at(-1)).toMatchObject({
      type: "session.end",
      status: "aborted",
    });

    // Another instance of the session resumes the attempt.
    const resumed = await start(f, { resume: true, until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    expect(f.rpc.children).toHaveLength(2);
    // The implement turn and the first review replay from the journal: the
    // new session is sent neither, only the turn that never completed.
    expect(f.sent.filter((turn) => turn.kind === "implement")).toHaveLength(1);
    expect(f.calls("code-review", "P1")).toHaveLength(2);
    expect(f.prompts(1).map((turn) => turn.kind)).toEqual(["repair"]);
    const brief = f.prompts(1)[0].prompt;
    expect(brief).toContain("## Resuming this phase");
    expect(brief).toContain("## Yardstick");
    expect(brief).toContain("- F1 (high, open) at a.txt:1");
    // The interrupted turn left work behind, which the brief says to keep.
    expect(brief).toContain("Continue partial work.");
    expect(attemptSessions(f.attempt("P1"))).toHaveLength(2);
  });

  it("refuses a phase on a stage runner that opens no session", async () => {
    const { agent } = scripted();
    const s = await setup(agent);
    // A bare function: a runner of one-shot stages and nothing else.
    const plain: StageRunner = (request) => agent(request as never) as never;
    const executor = new LoopExecutor(s.pi, {
      agent: plain,
      preflight: async () => {},
    });
    const loop = await executor.start(s.ctx, s.repo, s.key);
    expect((await loop.done).reason).toContain(
      "The stage runner opens no agent session",
    );
  });
});
