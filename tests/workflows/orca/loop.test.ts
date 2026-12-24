import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Static, TSchema } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireOwnership,
  ManualRecovery,
} from "../../../src/core/execution/api.ts";
import { refreshLogRoot } from "../../../src/session/agents/api.ts";
import { takeCheckSlot } from "../../../src/workflows/orca/check-slot.ts";
import { checksFile } from "../../../src/workflows/orca/checks.ts";
import type { Finding } from "../../../src/workflows/orca/contracts.ts";
import { CheckDecisions } from "../../../src/workflows/orca/decisions.ts";
import {
  renderDigest,
  renderReport,
} from "../../../src/workflows/orca/documents.ts";
import {
  type ActiveLoop,
  adHocRefusal,
  askStopMode,
  buildOf,
  executorLock,
  failureLine,
  fixGuidance,
  fixPhase,
  isConflict,
  LoopExecutor,
  latestAttempt,
  loopDir,
  NeedsPlan,
  nextPhase,
  parseLoop,
  phaseReport,
  loopRefusal as refusalOf,
  rulingChoices,
  rulingOf,
  staleStop,
  verifyFailure,
} from "../../../src/workflows/orca/loop.ts";
import {
  emptyReport,
  recordPhase,
  verdict,
} from "../../../src/workflows/orca/objective.ts";
import {
  ObjectiveOwner,
  sessionLock,
} from "../../../src/workflows/orca/objective-owner.ts";
import type {
  ChatQuestion,
  ChatReply,
} from "../../../src/workflows/orca/objective-questions.ts";
import {
  createObjectiveWorktree,
  objectiveDigest,
} from "../../../src/workflows/orca/objective-session.ts";
import * as objectiveStore from "../../../src/workflows/orca/objective-store.ts";
import {
  addAdHocPhase,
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
  stateOf,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import { decide } from "../../../src/workflows/orca/objective-tools.ts";
import { liveDigest } from "../../../src/workflows/orca/objective-view.ts";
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
import {
  type Asked,
  answer,
  asks,
  contextOf,
  fixture,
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
  planAnswered,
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

const cleanups: Array<() => void> = [];
// Whole builds with real git: some take most of the usual five seconds alone.
vi.setConfig({ testTimeout: 20000 });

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
  /** The blockers the verifier returns. */
  blockers?: string[];
}
function scripted(script: Script = {}) {
  const trace: string[] = [];
  const reviews = new Map<string, number>();
  const repairs = new Map<string, number>();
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
        case "verify":
          return {
            coverage: ["R1", "R2", "G7"].map((id) => ({
              briefId: id,
              met: !script.unmet?.includes(id),
              evidence: id,
            })),
            blockers: script.blockers ?? [],
          } as Static<T>;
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
      draft([phase(1, { design: ["G7"] }), phase(2)]),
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
            : c.id === "e2e" && options.e2e
              ? [{ ...c, run: options.e2e }]
              : [c],
        ),
      }),
    );
  }
  // Whoever a test does not have ask gives nobody an answer.
  const user: Asked = {
    choose: vi.fn(async () => undefined),
    words: vi.fn(async () => undefined),
  };
  const ask = asks(user);
  const executor = new LoopExecutor(f.pi, {
    ask,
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
  return { ...f, key, worktree, executor, user, ask, plan, state, notices };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const run = async (s: Setup, options = {}) => {
  const loop = await s.executor.start(s.ctx, s.repo, s.key, options);
  return { loop, outcome: await loop.done };
};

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

describe("askStopMode", () => {
  it("withdraws its question when the loop ends, and binds the answer to the phase it showed", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let current: string | undefined = "P1";
    let end = () => {};
    const done = new Promise<never>((_resolve, reject) => {
      end = () => reject(new Error("over"));
    });
    const loop = { key: "k", title: "Two files", current: () => current, done };
    f.ctx.ui.select = async (title, labels) => {
      expect(title).toContain("Stop the build of Two files?");
      expect(labels).toEqual(["After P1", "Now"]);
      return "After P1";
    };
    await expect(askStopMode(f.ctx, loop)).resolves.toEqual({
      mode: "after",
      after: "P1",
    });
    f.ctx.ui.select = async () => {
      current = "P2";
      return "After P1";
    };
    current = "P1";
    await expect(askStopMode(f.ctx, loop)).rejects.toThrow(
      "The build is past P1 already and works on P2; it was not stopped",
    );
    f.ctx.ui.select = (_title, _labels, options) =>
      new Promise((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(undefined)),
      );
    const asked = askStopMode(f.ctx, loop);
    end();
    await expect(asked).resolves.toBeUndefined();
  });
});

describe("verifyFailure", () => {
  const requirements = [{ id: "R1" }, { id: "R2" }];
  const design = [
    { id: "G1", title: "Own name" },
    { id: "G2", title: "Endings" },
  ];
  const covered = (met: Record<string, boolean>, blockers: string[] = []) => ({
    coverage: Object.entries(met).map(([briefId, ok]) => ({
      briefId,
      met: ok,
      evidence: briefId,
    })),
    blockers,
  });
  it("passes when every requirement and design point is met", () => {
    const failure = verifyFailure(
      [{ id: "A1", ok: true, detail: "" }],
      covered({ R1: true, R2: true, G1: true, G2: true }),
      new Map(),
      requirements,
      design,
    );
    expect(failure).toEqual({ regressions: [], gaps: [] });
    expect(failureLine(failure)).toBe("");
  });
  it("reports a design point not met, or not judged at all, as a spec gap beside the rest", () => {
    const failure = verifyFailure(
      [{ id: "A1", ok: false, detail: "" }],
      covered({ R1: true, R2: false, G1: false }, [
        "conflict: G2 vs D3 — the code follows D3",
      ]),
      new Map(),
      requirements,
      design,
    );
    expect(failure).toEqual({
      regressions: ["A1"],
      gaps: [
        "R2 unmet",
        "spec: G1 Own name",
        "spec: G2 Endings",
        "conflict: G2 vs D3 — the code follows D3",
      ],
    });
    // A gap is the user's to settle: the fix phase restores commands only.
    expect(failureLine(failure)).toBe(
      "check A1; R2 unmet; spec: G1 Own name; spec: G2 Endings; conflict: G2 vs D3 — the code follows D3",
    );
  });
  it("holds a requirement or design point judged twice to every judgment of it", () => {
    const twice = {
      coverage: [
        { briefId: "R1", met: true, evidence: "x" },
        { briefId: "R2", met: true, evidence: "x" },
        { briefId: "R2", met: true, evidence: "y" },
        { briefId: "G1", met: false, evidence: "x" },
        { briefId: "G1", met: true, evidence: "y" },
        { briefId: "G2", met: true, evidence: "x" },
      ],
      blockers: [],
    };
    expect(
      verifyFailure([], twice, new Map(), requirements, design).gaps,
    ).toEqual(["spec: G1 Own name"]);
    // Nothing judged at all: every id is a gap, said by name.
    expect(
      verifyFailure([], covered({}), new Map(), requirements, design).gaps,
    ).toEqual([
      "R1 unmet",
      "R2 unmet",
      "spec: G1 Own name",
      "spec: G2 Endings",
    ]);
  });
  it("gives a fix phase no blocker that names a design point", () => {
    expect(
      fixGuidance([
        "conflict: G2 vs D3 — the code follows D3",
        "G2 is not delivered: b.txt ends in CRLF",
        "b.txt (G12) is short",
        "a.txt is empty",
        "GET /health fails",
      ]),
    ).toEqual(["a.txt is empty", "GET /health fails"]);
  });
  it("tells a conflict from any other blocker", () => {
    expect(isConflict("conflict: G2 vs D3 — the code follows D3")).toBe(true);
    expect(isConflict("  Conflict: G1 vs D2")).toBe(true);
    expect(isConflict("a.txt is empty; no conflict: fine")).toBe(false);
  });
  it("carries the design points of the phases whose checks regressed into the fix phase, those the spec still has", () => {
    const plan = installed([
      phase(1, { state: "done", commit: SHA, design: ["G1"] }),
      phase(2, { state: "done", commit: SHA, design: ["G1", "G2"] }),
    ]);
    const commands = plan.phases.flatMap((p) => p.acceptance);
    const a2 = [{ id: "A2", ok: false, detail: "missing" }];
    expect(fixPhase(plan, "P2", a2, commands, design).design).toEqual([
      "G1",
      "G2",
    ]);
    expect(
      fixPhase(
        plan,
        "P2",
        [{ id: "A1", ok: false, detail: "missing" }],
        commands,
        design,
      ).design,
    ).toEqual(["G1"]);
    // G2 was removed from the spec since: it binds nothing, and a fix
    // phase citing it would not validate.
    const live = [{ id: "G1", title: "Own name", text: "x" }];
    const fix = fixPhase(plan, "P2", a2, commands, live);
    expect(fix.design).toEqual(["G1"]);
    const records = {
      objective: objective({ design: live }),
      decisions: [decision()],
      plan,
    };
    expect(adHocRefusal(records, fix, new Set(), "verify")).toBeUndefined();
    expect(
      adHocRefusal(
        records,
        { ...fix, design: ["G1", "G2"] },
        new Set(),
        "verify",
      ),
    ).toContain("cites unknown design point G2");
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
    // A blocked phase stops the pass: P3 is independent of it and waits too.
    const blocked = phase(1, { state: "blocked", blockedOn: "D1" });
    expect(
      nextPhase(
        installed([blocked, phase(2, { dependencies: ["P1"] }), phase(3)]),
      ),
    ).toBeUndefined();
    // Only the phase the loop left active still resumes past it.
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
  it("starts no phase while one is blocked, naming it, its decision and what lifts it", () => {
    const open = decision({ id: "D2", state: "open" });
    const held = [
      phase(1, { state: "blocked", blockedOn: "D2" }),
      phase(2, { dependencies: ["P1"] }),
      phase(3),
    ];
    const waits = { ...records(held), decisions: [decision(), open] };
    const refusal =
      "P1 is blocked on D2: no phase starts while one is blocked. Decide D2 in the discussion, then /obj start plans P1 again";
    expect(loopRefusal(waits)).toBe(refusal);
    expect(loopRefusal(waits, { until: "P3" })).toBe(refusal);
    expect(loopRefusal(waits, { adHoc: true })).toBe(refusal);
    // Decided but not replanned: the phase is still blocked.
    expect(
      loopRefusal({
        ...waits,
        decisions: [decision(), { ...open, state: "decided", decision: "LF" }],
      }),
    ).toBe(
      "P1 is blocked on D2: no phase starts while one is blocked, and what it waits on is decided. /obj start plans it again",
    );
    expect(
      loopRefusal({
        ...waits,
        decisions: [decision(), open, decision({ id: "D3", state: "open" })],
        plan: installed([
          ...held,
          phase(4, { state: "blocked", blockedOn: "D3" }),
        ]),
      }),
    ).toBe(
      "P1 is blocked on D2, P4 on D3: no phase starts while one is blocked. Decide D2, D3 in the discussion, then /obj start plans P1, P4 again",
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
      /^P1 is blocked on D2: no phase starts/,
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
  it("offers what each stop point can be ruled", () => {
    const labels = (stop: Parameters<typeof rulingChoices>[0]) =>
      rulingChoices(stop).map((c) => c.label);
    expect(
      labels({
        id: "round-1",
        round: 1,
        kind: "stall",
        reason: "r",
        findings: [high()],
      }),
    ).toEqual([
      "Continue: one more repair round",
      "Decline a finding, with a reason",
      "Commit anyway (the deliverable becomes unverified)",
      "Block: open a decision and stop the build",
    ]);
    expect(
      labels({
        id: "round-2",
        round: 2,
        kind: "check",
        reason: "r",
        findings: [],
      }),
    ).toEqual([
      "Continue: one more repair round",
      "Block: open a decision and stop the build",
    ]);
    // A repair's decline of a blocking finding is settled or sent back.
    expect(
      labels({
        id: "decline-1-F1",
        round: 1,
        kind: "decline",
        reason: "r",
        findings: [high()],
        declined: { finding: "F1", reason: "It is right" },
      }),
    ).toEqual([
      "Decline it: the repair is right, and your decline settles it",
      "Fix it: send it back to repair with your reason",
      "Block: open a decision and stop the build",
    ]);
    // Failing checks may be accepted: as red at the base when the repair
    // said so, or for the phase. Where only a check fails again, carrying
    // on stands in for committing anyway.
    const check = {
      id: "round-2",
      round: 2,
      kind: "check" as const,
      reason: "r",
      findings: [],
    };
    expect(
      rulingChoices(check, {
        failing: ["lint", "test"],
        atBase: [{ check: "lint", description: "gocognit on main.go" }],
      }),
    ).toEqual([
      { label: "Continue: one more repair round" },
      {
        label:
          "Accept it as known red at the base, for the whole objective, with a reason",
        description: "lint: gocognit on main.go",
      },
      {
        label:
          "Carry on with it red, this phase only, with a reason (unverified until final acceptance passes)",
        description: "lint, test",
      },
      { label: "Block: open a decision and stop the build" },
    ]);
    // One more repair would only repeat the last, which changed nothing.
    for (const kind of ["check", "stall", "empty"] as const)
      expect(
        rulingChoices(
          { ...check, kind, stuck: true },
          { failing: ["lint"], atBase: [] },
        ).map((c) => c.label[0]),
      ).toEqual([...(kind === "stall" ? "CCB" : "CB")]);
    expect(
      rulingChoices(
        { ...check, kind: "stall", findings: [high()] },
        { failing: ["lint"], atBase: [] },
      ).map((c) => c.label),
    ).toEqual([
      "Continue: one more repair round",
      "Decline a finding, with a reason",
      "Carry on with it red, this phase only, with a reason (unverified until final acceptance passes)",
      "Commit anyway (the deliverable becomes unverified)",
      "Block: open a decision and stop the build",
    ]);
    // A phase that changed nothing has no finding to decline and no tree
    // to commit.
    expect(
      labels({
        id: "round-1",
        round: 1,
        kind: "empty",
        reason: "r",
        findings: [],
      }),
    ).toEqual([
      "Continue: one more repair round",
      "Block: open a decision and stop the build",
    ]);
    // A refused commit is never committed over: a hook is not bypassed.
    expect(
      labels({
        id: "hook-2",
        round: 1,
        kind: "commit",
        reason: "r",
        findings: [],
      }),
    ).toEqual([
      "Continue: one more repair round",
      "Block: open a decision and stop the build",
    ]);
    expect(
      labels({
        id: "commit-2",
        round: 1,
        kind: "commit",
        reason: "r",
        findings: [],
      }),
    ).toEqual([
      "Continue: go on to review",
      "Block: open a decision and stop the build",
    ]);
  });
});

describe("rulingOf", () => {
  const stop: StopPoint = {
    id: "round-1",
    round: 1,
    kind: "stall",
    reason: "r",
    findings: [high("F1"), high("F2")],
  };
  const offer = {
    failing: ["lint", "test"],
    atBase: [{ check: "lint", description: "gocognit" }],
  };
  /** What `words` rule, which start with the option's number. */
  const says = (words: string, at = stop, checks = offer) =>
    rulingOf(at, checks, { option: Number.parseInt(words, 10), words });

  it("rules what the option's number says, with the user's words after it as the reason", () => {
    expect(rulingChoices(stop, offer).map((c) => c.label[0])).toEqual([
      ..."CDACCB",
    ]);
    expect(says("1 go on")).toEqual({ kind: "continue" });
    expect(says("2 f2, it is meant\nthat way")).toEqual({
      kind: "decline",
      declines: [{ finding: "F2", reason: "it is meant\nthat way" }],
    });
    expect(says("3 because it was red before")).toEqual({
      kind: "accept",
      accepted: [
        {
          check: "lint",
          scope: "objective",
          description: "gocognit",
          reason: "because it was red before",
        },
      ],
    });
    expect(says("4 fixed next week")).toEqual({
      kind: "accept",
      accepted: ["lint", "test"].map((check) => ({
        check,
        scope: "phase",
        reason: "fixed next week",
      })),
    });
    expect(says("5")).toEqual({ kind: "commit" });
    expect(says("6")).toEqual({ kind: "block" });
  });

  it("says what an answer lacks: a reason, or the finding it is about", () => {
    expect(says("3")).toMatch(/^Why accept lint as red.*`3 because …`\.$/);
    expect(says("4")).toMatch(/^Why carry on with lint, test red\?/);
    for (const words of ["2", "2 it is meant so", "2 F9 it is meant so"])
      expect(says(words)).toMatch(/^Which finding, and why\? There is F1 \(/);
    expect(says("2 F2")).toMatch(/^Why decline F2\?.*`2 F2 because …`\.$/);
    // The only finding there is needs no id.
    const one = { ...stop, findings: [high("F1")] };
    expect(says("2 it is meant so", one)).toEqual({
      kind: "decline",
      declines: [{ finding: "F1", reason: "it is meant so" }],
    });
    expect(says("2 it is meant so F9", one)).toMatchObject({
      declines: [{ reason: "it is meant so F9" }],
    });
  });

  it("takes a finding by its whole id, and by no part of it", () => {
    const at = {
      ...stop,
      findings: ["F1", "F1-extra", "API-1"].map((id) => high(id)),
    };
    const declines = (finding: string) => ({
      kind: "decline",
      declines: [{ finding, reason: "because" }],
    });
    expect(says("2 F1-extra because", at)).toEqual(declines("F1-extra"));
    expect(says("2 api-1: because", at)).toEqual(declines("API-1"));
    expect(says("2 F1 because", at)).toEqual(declines("F1"));
    expect(says("2 F1-other because", at)).toMatch(/^Which finding/);
    expect(says("2 API-1:", at)).toMatch(/^Why decline API-1\?/);
    // As it is written, where the case is all that tells two apart.
    const twins = { ...stop, findings: [high("API-1"), high("api-1")] };
    expect(says("2 api-1 because", twins)).toEqual(declines("api-1"));
    expect(says("2 Api-1 because", twins)).toMatch(/^Which finding/);
    // The only one there is needs no name, but another's is no reason.
    const one = { ...stop, findings: [high("F1")] };
    for (const other of ["F2", "API-1:", "f2", "1-A", "AUTH-BYPASS"])
      expect(says(`2 ${other} because`, one)).toMatch(
        /^Which finding, and why\? There is F1 /,
      );
    for (const reason of ["because", "It is as F2 was", "a.txt is right"])
      expect(says(`2 ${reason}`, one)).toEqual({
        kind: "decline",
        declines: [{ finding: "F1", reason }],
      });
  });

  it("settles a repair's decline with its reason or the user's, and wants one to send it back", () => {
    const decline: StopPoint = {
      ...stop,
      kind: "decline",
      findings: [high("F1")],
      declined: { finding: "F1", reason: "It is right" },
    };
    const none = { failing: [], atBase: [] };
    expect(says("1", decline, none)).toEqual({
      kind: "decline",
      declines: [{ finding: "F1", reason: "It is right" }],
    });
    expect(says("1 The plan says so", decline, none)).toEqual({
      kind: "decline",
      declines: [{ finding: "F1", reason: "The plan says so" }],
    });
    expect(says("2", decline, none)).toMatch(/^Why must F1 be fixed\?/);
    expect(says("2 it breaks", decline, none)).toEqual({
      kind: "fix",
      fixes: [{ finding: "F1", reason: "it breaks" }],
    });
  });
});

describe("LoopExecutor", () => {
  it("builds the plan it was asked for, or none when another was installed meanwhile", async () => {
    const s = await setup(scripted().agent);
    const executor = new LoopExecutor(s.pi, {
      ask: s.ask,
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
        ask: s.ask,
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
      ask: s.ask,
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
    const outcome = await planAnswered(
      {
        ctx: s.ctx,
        exec,
        repo: s.repo,
        scopes: new Set(),
        agent: async (r) =>
          (r.stage === "planner" ? draft() : { findings: [] }) as never,
      },
      s.key,
      "1",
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
        ...{ ask: s.ask, agent: scriptRunner(agent), pause },
        preflight: async () => {},
      });
    const journal = (s: Setup, type: string) =>
      events(latestAttempt(s.repo, s.key, "P1") ?? "").filter(
        (e) => e.type === type,
      );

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
      expect(journal(s, "step-retry")).toHaveLength(1);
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
    const verify = JSON.parse(calls("verify")[0].prompt);
    expect(verify.brief.requirements.map((r: { id: string }) => r.id)).toEqual([
      "R1",
      "R2",
    ]);
    // The design reaches the verifier under its own id, in the brief and
    // in the spec that cites it: D1 is the decision, never a design point.
    expect(verify.brief.direction).toEqual([
      { id: "G7", text: "Own name: Each file names itself" },
    ]);
    expect(verify.context.spec.binding.direction[0]).toEqual({
      briefIds: ["G7"],
      text: "Own name: Each file names itself",
    });
    // The verifier sees which phase was bound to which design point.
    expect(
      verify.context.spec.items.map((i: { design: { id: string }[] }) =>
        i.design.map((g) => g.id),
      ),
    ).toEqual([["G7"], []]);
    expect(
      verify.context.checks.map((c: { id: string; ok: boolean }) => [
        c.id,
        c.ok,
      ]),
    ).toEqual([
      ["lint", true],
      ["e2e", true],
      ["A1", true],
      ["A2", true],
      ["final", true],
    ]);
    // The verifier judges against the decisions the phases were built under.
    expect(
      verify.context.spec.binding.direction.map(
        (d: { briefIds: string[] }) => d.briefIds[0],
      ),
    ).toContain("D1");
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

  it("sends the verifier long check output cut, and the same prompt again when resumed", async () => {
    let loop: ActiveLoop | undefined;
    let interrupt = true;
    const { agent, calls } = scripted({
      hook: (request) => {
        if (request.stage === "verify" && interrupt) {
          interrupt = false;
          loop?.stop("now");
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent, {
      e2e: "yes 'passed a case' | head -n 80000; echo $RANDOM$RANDOM",
    });
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    expect((await loop.done).reason).toMatch(
      /^Stopped during final acceptance/,
    );
    const resumed = await s.executor.start(s.ctx, s.repo, s.key);
    expect((await resumed.done).reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    const [first, second] = calls("verify").map((request) => request.prompt);
    expect(second).toBe(first);
    expect(first.length).toBeLessThan(50_000);
    const { context } = JSON.parse(first);
    expect(context.outputCut).toContain("The output of e2e was too long");
    expect(
      context.checks.find((c: { id: string }) => c.id === "e2e"),
    ).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/\[… \d+ characters left out …\]/),
    });
    // What the stage is journaled with holds all of it.
    const whole = contextOf(calls("verify")[1]).checks.find(
      (c: { id: string }) => c.id === "e2e",
    );
    expect(whole.detail.length).toBeGreaterThan(1024 * 1024);
  });

  it("checks an ad-hoc phase's own rows, not an interrupted final acceptance's, before it is written", async () => {
    let loop: ActiveLoop | undefined;
    let interrupt = true;
    const { agent } = scripted({
      hook: (request) => {
        if (request.stage === "verify" && interrupt) {
          interrupt = false;
          loop?.stop("now");
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent);
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    expect((await loop.done).reason).toMatch(
      /^Stopped during final acceptance/,
    );
    const rows: string[][] = [];
    const executor = new LoopExecutor(s.pi, {
      ask: s.ask,
      agent: scriptRunner(agent),
      preflight: async (_ctx, manifest) => {
        rows.push(Object.keys(manifest.options.models).sort());
        throw new Error("no implementer");
      },
    });
    await expect(
      executor.start(s.ctx, s.repo, s.key, {
        adHoc: {
          title: "Add notes",
          goal: "notes.txt exists",
          design: [],
          acceptance: [
            {
              id: "N1",
              command: "test",
              args: ["-f", "notes.txt"],
              timeout: 10000,
            },
          ],
        },
      }),
    ).rejects.toThrow("no implementer");
    expect(rows).toEqual([["code-review", "implement", "verify"]]);
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
  });

  it("stops now at the next checkpoint and resumes the phase from its last completed step", async () => {
    let loop: ActiveLoop | undefined;
    let stopped = false;
    const { agent, calls } = scripted({
      hook: (request) => {
        if (request.stage === "code-review" && !stopped) {
          stopped = true;
          loop?.stop("now");
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent);
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    const outcome = await loop.done;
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
  it("revalidates a phase interrupted with a dirty tree: checks and review over the tree as it is", async () => {
    let loop: ActiveLoop | undefined;
    let stopped = false;
    const { agent, calls } = scripted({
      hook: (request) => {
        if (request.stage === "implement" && !stopped) {
          stopped = true;
          fs.writeFileSync(
            path.join(request.options.cwd as string, "a.txt"),
            "half done\n",
          );
          loop?.stop("now");
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent);
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    expect(s.state("P1")?.state).toBe("active");
    expect(git(s.worktree, "status", "--porcelain")).toContain("a.txt");
    const resumed = await run(s, { until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    // The implementer never ran again; the reviewer saw the tree as it was.
    expect(calls("implement", "P1")).toHaveLength(1);
    expect(contextOf(calls("code-review", "P1")[0]).diff).toContain(
      "half done",
    );
    const attempt = latestAttempt(s.repo, s.key, "P1") ?? "";
    expect(events(attempt).some((e) => e.type === "revalidated")).toBe(true);
    expect(git(s.worktree, "show", `${s.state("P1")?.commit}:a.txt`)).toBe(
      "half done",
    );
  });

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

  it("waits for as long as the user takes, ends with the build, and asks again what has no answer", async () => {
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    const asked: { question: ChatQuestion; signal: AbortSignal }[] = [];
    let reply: ChatReply | undefined;
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight: async () => {},
      ask: async (key, question, signal) => {
        expect(key).toBe(s.key);
        asked.push({ question, signal });
        if (reply) return reply;
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      },
    });
    const start = () => executor.start(s.ctx, s.repo, s.key, { until: "P1" });
    const loop = await start();
    await vi.waitFor(() => expect(asked).toHaveLength(1), 20_000);
    expect(asked[0].question).toEqual({
      id: expect.any(String),
      title: "P1 Create a · round 1: the review rounds stalled",
      message: expect.stringContaining("The review blocks on: F1 (high"),
      options: [
        "Continue: one more repair round",
        "Decline a finding, with a reason",
        "Commit anyway (the deliverable becomes unverified)",
        "Block: open a decision and stop the build",
      ],
    });
    expect(loop.waiting()).toBe(true);
    // Whoever looks reads it off the records.
    expect(buildOf(s.repo, s.key)?.asks).toMatchObject(asked[0].question);
    loop.stop("now");
    expect((await loop.done).reason).toContain("P1 stays active");
    expect(asked[0].signal.aborted).toBe(true);
    expect(loop.waiting()).toBe(false);
    expect(buildOf(s.repo, s.key)).toBeUndefined();
    expect(journal(s, "user-answer")).toEqual([]);

    // The same question. This time the build ends once its decision is saved.
    reply = { option: 2, words: "2 it is meant so" };
    const save = objectiveStore.saveDecision;
    const failing = vi
      .spyOn(objectiveStore, "saveDecision")
      .mockImplementationOnce((...args) => {
        save(...args);
        throw new Error("no disk");
      });
    expect((await (await start()).done).reason).toContain("no disk");
    failing.mockRestore();
    expect(asked[1].question).toEqual(asked[0].question);
    expect(journal(s, "user-question")).toHaveLength(2);
    // What was answered is not asked again.
    expect((await (await start()).done).done).toEqual(["P1"]);
    expect(asked).toHaveLength(2);
    expect(journal(s, "user-answer").map((e) => e.data)).toEqual([
      { id: asked[0].question.id, option: 2, words: "2 it is meant so" },
    ]);
    expect(s.notices()).toContain(
      "Your answer to “P1 Create a · round 1: the review rounds stalled”: 2 Decline a finding, with a reason\n2 it is meant so",
    );
    expect(
      loadDecisions(s.repo, s.key).filter(
        (d) => d.decision === "Decline F1: it is meant so",
      ),
    ).toHaveLength(1);
    expect(calls("repair", "P1")).toHaveLength(1);
  });

  it("takes a ruling after it was told to stop after the phase", async () => {
    const { agent } = scripted({
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    let loop: ActiveLoop | undefined;
    s.user.choose = answer((_title, labels) => {
      loop?.stop("after");
      return labels.find((l) => l.startsWith("Commit anyway"));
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
    s.user.choose = answer((_title, labels) => {
      if (!edited) {
        edited = fs.readFileSync(file, "utf8");
        fs.writeFileSync(file, "by hand\n");
      }
      return labels.find((l) => l.startsWith("Commit anyway"));
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.reason).toContain(
      "Your answer was not recorded: candidate changed (a.txt)",
    );
    expect(journal(s, "user-answer")).toEqual([]);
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
    "asks about %s only on the tree that it was about, also after a stop",
    async (_what, title, rounds, declines) => {
      const { agent } = scripted({
        review: (key, round) =>
          key === "P1" && round < rounds ? [high()] : [],
        declines,
      });
      const s = await setup(agent);
      const waits = vi.fn(async () => undefined);
      s.user.choose = waits;
      const loop = await s.executor.start(s.ctx, s.repo, s.key, {
        until: "P1",
      });
      await vi.waitFor(() => expect(waits).toHaveBeenCalledOnce(), 20_000);
      loop.stop("now");
      await loop.done;
      const file = path.join(s.worktree, "a.txt");
      const before = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, "by hand\n");
      const asked = vi.fn(
        answer((_title, labels) =>
          labels.find((l) => /^(Commit anyway|Decline it)/.test(l)),
        ),
      );
      s.user.choose = asked;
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
  ])("records no answer once %s", async (what, of, why) => {
    const { agent } = scripted({
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    const lock = of(s.repo, s.key);
    let other: ReturnType<typeof acquireOwnership> | undefined;
    s.user.choose = answer((_title, labels) => {
      fs.rmSync(lock, { recursive: true });
      if (!what.includes("nobody")) other = acquireOwnership(lock);
      return labels.find((l) => l.startsWith("Commit anyway"));
    });
    const { outcome } = await run(s, { until: "P1" });
    other?.release();
    expect(outcome.reason).toContain(why);
    expect(outcome.reason).toContain("othing was recorded");
    expect(journal(s, "user-question")).toHaveLength(1);
    expect(journal(s, "user-answer")).toEqual([]);
    expect(loadDecisions(s.repo, s.key)).toHaveLength(1);
  });

  it("offers the model no choice about a check that was the user's to rule on", async () => {
    const { agent, calls } = scripted({
      repair: (_id, n) => (n === 0 ? "broken\n" : "fixed\n"),
    });
    const s = await setup(agent, { lint: "grep -q fixed a.txt" });
    let idle = false;
    const ctx = Object.assign(s.ctx, {
      isIdle: () => idle,
      sessionManager: { getSessionId: () => "session" },
    });
    const sendMessage = vi.fn();
    const executor = new LoopExecutor(s.pi, {
      ask: s.ask,
      agent: scriptRunner(agent),
      decisions: new CheckDecisions({ sendMessage }),
      preflight: async () => {},
    });
    const waits = vi.fn(async () => undefined);
    s.user.choose = waits;
    const loop = await executor.start(ctx, s.repo, s.key, { until: "P1" });
    await vi.waitFor(() => expect(waits).toHaveBeenCalledOnce(), 20_000);
    loop.stop("now");
    await loop.done;
    idle = true;
    const asked = vi.fn(answer((_title, labels) => labels[0]));
    s.user.choose = asked;
    const again = await executor.start(ctx, s.repo, s.key, { until: "P1" });
    expect((await again.done).done).toEqual(["P1"]);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(asked).toHaveBeenCalledOnce();
    expect(calls("repair", "P1")).toHaveLength(2);
  }, 15000);

  it("asks when a finding a repair was handed is back, and continues one round at a time", async () => {
    const { agent, calls } = scripted({
      review: (key, round) => (key === "P1" && round < 3 ? [high()] : []),
      repair: (_key, round) => `repair ${round}\n`,
    });
    const s = await setup(agent);
    const asked: string[][] = [];
    s.user.choose = answer((title, labels) => {
      asked.push([title, ...labels]);
      return labels[0];
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    // The second review brings F1 back, and so does the third: each asks.
    expect(asked).toHaveLength(2);
    expect(asked[0][0]).toMatch(
      /^P1 Create a · round 1: the review rounds stalled\nA finding an earlier repair was handed is back: F1\. The review blocks on: F1 \(high/,
    );
    expect(asked[0].slice(1)).toEqual([
      "Continue: one more repair round",
      "Decline a finding, with a reason",
      "Commit anyway (the deliverable becomes unverified)",
      "Block: open a decision and stop the build",
    ]);
    expect(asked[1][0]).toMatch(/· round 2: the review rounds stalled\n/);
    expect(calls("repair", "P1")).toHaveLength(3);
    const ruling = loadDecisions(s.repo, s.key).find(
      (d) => d.source === "P1 round 1 (stall)",
    );
    expect(ruling).toMatchObject({
      state: "decided",
      decision: "Continue: one more repair round",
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

  it("has no round cap below the fifth review: new blocking findings, no more than before, move on unasked", async () => {
    const { agent, calls } = scripted({
      // A new finding in each of the first four reviews.
      review: (key, round) =>
        key === "P1" && round < 4 ? [high(`F${round + 1}`)] : [],
      repair: (_key, round) => `repair ${round}\n`,
    });
    const s = await setup(agent);
    s.user.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.user.choose).not.toHaveBeenCalled();
    expect(calls("repair", "P1")).toHaveLength(4);
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(5);
    // A later reviewer is told which IDs are taken: IDs match the rounds.
    expect(reviews[3].prompt).toContain(
      "Give a new finding an ID none of these used: F1, F2, F3.",
    );
    expect(loadReport(s.repo, s.key).phases[0]).toMatchObject({
      rounds: 5,
      repairs: 4,
    });
  });

  it("commits what the fifth review passes with a low finding, for which no round is left", async () => {
    const { agent, calls } = scripted({
      review: (_key, n) =>
        n < 4 ? [high(`F${n + 1}`)] : [{ ...high("F5"), severity: "low" }],
      repair: (_key, n) => `repair ${n}\n`,
    });
    const s = await setup(agent);
    s.user.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.user.choose).not.toHaveBeenCalled();
    expect(calls("repair", "P1")).toHaveLength(4);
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
    s.user.choose = answer((_title, labels) => {
      choices.push(labels);
      return labels.find((l) => l.startsWith("Block"));
    });
    await run(s, { until: "P1" });
    expect(choices).toHaveLength(1);
    expect(choices[0].some((l) => l.startsWith("Continue"))).toBe(false);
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
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels[0];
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
    s.user.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.user.choose).not.toHaveBeenCalled();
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
    s.user.choose = answer((title, labels) => {
      asked.push([title, ...labels]);
      return labels[0];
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
    expect(asked[0].slice(1)).toEqual([
      "Continue: one more repair round",
      "Carry on with it red, this phase only, with a reason (unverified until final acceptance passes) — lint",
      "Block: open a decision and stop the build",
    ]);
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
    s.user.choose = vi.fn(async () => undefined);
    loop = await s.executor.start(s.ctx, s.repo, s.key, { until: "P1" });
    await loop.done;
    expect(s.state("P1")?.state).toBe("active");
    const resumed = await run(s, { until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    expect(s.user.choose).not.toHaveBeenCalled();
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
  it("uses a single conversation choice for another bounded repair, then commits once", async () => {
    const { agent, calls } = scripted({
      repair: (_id, n) => (n === 0 ? "broken\n" : "fixed\n"),
    });
    const s = await setup(agent, { lint: "grep -q fixed a.txt" });
    const ctx = Object.assign(s.ctx, {
      isIdle: () => true,
      sessionManager: { getSessionId: () => "session" },
    });
    const sendMessage = vi.fn();
    const decisions = new CheckDecisions({ sendMessage });
    const executor = new LoopExecutor(s.pi, {
      ask: s.ask,
      agent: scriptRunner(agent),
      decisions,
      preflight: async () => {},
    });
    const active = await executor.start(ctx, s.repo, s.key, { until: "P1" });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce(), {
      timeout: 10000,
    });
    const q = decisions.pending(s.key);
    if (!q) throw new Error("Missing check question");
    expect(q.remaining).toBe(3);
    await decisions.reply(ctx, s.key, {
      id: q.id,
      action: "repair",
      reason: "Match the required text",
    });
    expect((await active.done).done).toEqual(["P1"]);
    expect(calls("repair", "P1")).toHaveLength(2);
    expect(git(s.worktree, "rev-list", "--count", "main..HEAD")).toBe("1");
    expect(loadDecisions(s.repo, s.key).at(-1)?.why).toBe(
      "Match the required text",
    );
  }, 15000);
  it("asks the user when the conversation is busy, instead of stopping the pass", async () => {
    const { agent, calls } = scripted({
      repair: (_id, n) => (n === 0 ? "broken\n" : "fixed\n"),
    });
    const s = await setup(agent, { lint: "grep -q fixed a.txt" });
    const ctx = Object.assign(s.ctx, {
      isIdle: () => false,
      sessionManager: { getSessionId: () => "session" },
    });
    const asked: string[] = [];
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels[0];
    });
    const sendMessage = vi.fn();
    const executor = new LoopExecutor(s.pi, {
      ask: s.ask,
      agent: scriptRunner(agent),
      decisions: new CheckDecisions({ sendMessage }),
      preflight: async () => {},
    });
    const active = await executor.start(ctx, s.repo, s.key, { until: "P1" });
    expect((await active.done).done).toEqual(["P1"]);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("a check fails again");
    expect(calls("repair", "P1")).toHaveLength(2);
  }, 15000);
  it("asks the user when the question to the conversation is cancelled, and goes on", async () => {
    const { agent, calls } = scripted({
      repair: (_id, n) => (n === 0 ? "broken\n" : "fixed\n"),
    });
    const s = await setup(agent, { lint: "grep -q fixed a.txt" });
    const ctx = Object.assign(s.ctx, {
      isIdle: () => true,
      sessionManager: { getSessionId: () => "session" },
    });
    const asked: string[] = [];
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels[0];
    });
    const sendMessage = vi.fn();
    const decisions = new CheckDecisions({ sendMessage });
    const executor = new LoopExecutor(s.pi, {
      ask: s.ask,
      agent: scriptRunner(agent),
      decisions,
      preflight: async () => {},
    });
    const active = await executor.start(ctx, s.repo, s.key, { until: "P1" });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce(), {
      timeout: 10000,
    });
    decisions.cancel();
    expect((await active.done).done).toEqual(["P1"]);
    expect(asked).toHaveLength(1);
    expect(calls("repair", "P1")).toHaveLength(2);
  }, 15000);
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
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels[0];
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    // The first failure is repaired unasked; every one after it asks.
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain("round 1: a check fails again");
    expect(asked[1]).toContain("round 2: a check fails again");
    expect(calls("repair", "P1")).toHaveLength(3);
    expect(calls("code-review", "P1")).toHaveLength(4);
  });

  it.each([
    // Written before attempts had a generation.
    [
      undefined,
      /Older attempt generation\. Finish it on the last build that ran it \(3f08e63\)/,
    ],
    // The generation before rows froze a harness.
    [
      1,
      /Older attempt generation\. Finish it on the last build that ran it \(2d7f11c\)/,
    ],
    // The generation whose phases froze a `repair` row and spawned a fresh
    // repair agent each round.
    [
      2,
      /Older attempt generation\. Finish it on the last build that ran it \(19a1c33\)/,
    ],
    // The generation whose items carried no design points.
    [
      3,
      /Older attempt generation\. Finish it on the last build that ran it \(29488dc\)/,
    ],
    // The generation whose final acceptance froze no intent beside its spec.
    [
      4,
      /Older attempt generation\. Finish it on the last build that ran it \(e218a76\)/,
    ],
    // The generation that froze the reviewer's row as `review`.
    [
      5,
      /Older attempt generation\. Finish it on the last build that ran it \(2dc5b72\)/,
    ],
    // The generation whose rounds did not say which red checks gated them.
    [
      6,
      /Older attempt generation\. Finish it on the last build that ran it \(36c55cc\)/,
    ],
    [999, /Newer attempt generation 999/],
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
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels[0];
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
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels[0];
    });
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(asked).toEqual([]);
    expect(calls("repair", "P1")).toHaveLength(0);
    expect(loadReport(s.repo, s.key).phases[0].unresolved).toEqual([
      expect.objectContaining({ id: "F2", fixLocation: "another-item" }),
    ]);
  });

  it("declines a disputed finding with a reason, which settles it", async () => {
    const { agent, calls } = scripted({
      // The repair leaves the tree as it was; the review repeats F1 once more.
      review: (key, round) => (key === "P1" && round < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Decline")),
    );
    s.user.words = vi.fn(async () => "a.txt holds its id on purpose");
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    // No repair round after the decline: the next review weighed it.
    expect(calls("repair", "P1")).toHaveLength(1);
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(3);
    expect(contextOf(reviews[2]).declines).toEqual([
      { finding: "F1", reason: "a.txt holds its id on purpose" },
    ]);
    expect(reviews[2].prompt).toContain(
      "F1 (high) at a.txt:1: Wrong content Declined by the user: a.txt holds its id on purpose",
    );
    expect(
      loadDecisions(s.repo, s.key).find(
        (d) => d.source === "P1 round 1 (stall)",
      ),
    ).toMatchObject({
      state: "decided",
      decision: "Decline F1: a.txt holds its id on purpose",
      why: "a.txt holds its id on purpose",
    });
    expect(loadReport(s.repo, s.key).phases[0].declines).toEqual([
      { finding: "F1", reason: "a.txt holds its id on purpose" },
    ]);
  });

  it("never gates again on a finding the user declined, however the reviewer re-raises it", async () => {
    const { agent, calls } = scripted({
      // The repair leaves the tree as it was, and the reviewer never lets go:
      // once declined, it rebuts the decline in every review.
      review: (key, round) =>
        key === "P1"
          ? [round < 2 ? high() : { ...high(), rebuttal: "It is still wrong" }]
          : [],
    });
    const s = await setup(agent);
    const asked: string[] = [];
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels.find((l) => l.startsWith("Decline"));
    });
    s.user.words = vi.fn(async () => "a.txt holds its id on purpose");
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    // One ruling, and the re-raised finding reached no repair and no user.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("round 1: the review rounds stalled");
    expect(calls("repair", "P1")).toHaveLength(1);
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(3);
    // The journaled context is what it always was; the prompt tells the
    // user's decline apart, as closed rather than open to rebuttal.
    expect(contextOf(reviews[2]).declines).toEqual([
      { finding: "F1", reason: "a.txt holds its id on purpose" },
    ]);
    expect(reviews[2].prompt).toContain("## Settled by the user");
    expect(reviews[2].prompt).toContain("not open to rebuttal");
    expect(reviews[2].prompt).not.toContain("## Declined by the repair stage");
    expect(reviews[2].prompt).not.toContain("## Previous findings");
    expect(reviews[1].prompt).not.toContain("## Settled by the user");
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
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return asked.length === 1
        ? labels.find((l) => l.startsWith("Decline"))
        : labels[0];
    });
    s.user.words = vi.fn(async () => "F1 It is how it should be");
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
    expect(repairs[0].prompt).not.toContain("## Settled by the user");
    expect(repairs[1].prompt).toContain("## Settled by the user");
    expect(repairs[1].prompt).toContain(
      "F1 (high) at a.txt:1: Wrong content Declined by the user: It is how it should be",
    );
    expect(handed(repairs[3])).toEqual(["F2"]);
    expect(calls("code-review", "P1")).toHaveLength(5);
    expect(
      loadReport(s.repo, s.key).phases[0].unresolved.map((f) => f.id),
    ).toEqual([]);
  });

  it("puts a repair's decline of a blocking finding to the user before the next review: declining it settles it", async () => {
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
    s.user.choose = answer((title, labels) => {
      asked.push([title, ...labels]);
      // The ruling comes before any review of the repair's result.
      expect(calls("code-review", "P1")).toHaveLength(1);
      return labels.find((l) => l.startsWith("Decline it"));
    });
    // Just agreeing: the repair's reason is the decline's.
    s.user.words = vi.fn(async () => "");
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toContain(
      "round 1: the repair declined a blocking finding",
    );
    expect(asked[0][0]).toContain("F1 (high, local-code) at a.txt:1");
    expect(asked[0][0]).toContain("Its reason: a.txt is as the plan says");
    expect(asked[0].slice(1)).toEqual([
      "Decline it: the repair is right, and your decline settles it",
      "Fix it: send it back to repair with your reason",
      "Block: open a decision and stop the build",
    ]);
    // Settled: the re-raised finding gates nothing and reaches no repair.
    expect(calls("repair", "P1")).toHaveLength(1);
    expect(calls("repair", "P1")[0].prompt).toContain(
      "declining one disputes it",
    );
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(2);
    expect(reviews[1].prompt).toContain("## Settled by the user");
    expect(reviews[1].prompt).not.toContain("## Declined by the repair stage");
    expect(
      loadDecisions(s.repo, s.key).find(
        (d) => d.source === "P1 round 1 (decline)",
      ),
    ).toMatchObject({
      state: "decided",
      decision: "Decline F1: a.txt is as the plan says",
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
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels.find((l) => l.startsWith("Fix it")) ?? labels[0];
    });
    s.user.words = vi.fn(async () => "The requirement names another line");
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
    expect(repairs[0].prompt).not.toContain("## Sent back by the user");
    for (const repair of repairs.slice(1)) {
      expect(repair.prompt).toContain("## Sent back by the user");
      expect(repair.prompt).toContain("F1: The requirement names another line");
    }
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(3);
    // No review is handed the repair's decline of it to weigh.
    for (const review of reviews.slice(1)) {
      expect(contextOf(review).declines).toEqual([]);
      expect(review.prompt).not.toContain("## Declined by the repair stage");
      expect(review.prompt).not.toContain("## Settled by the user");
    }
    expect(
      loadDecisions(s.repo, s.key).find(
        (d) => d.source === "P1 round 1 (decline)",
      ),
    ).toMatchObject({
      state: "decided",
      decision: "Fix F1: The requirement names another line",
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
    s.user.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.user.choose).not.toHaveBeenCalled();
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
    s.user.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.user.choose).not.toHaveBeenCalled();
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
    s.user.choose = answer((_title, labels) => {
      rulings++;
      return labels.find((l) => l.startsWith("Decline it"));
    });
    s.user.words = vi.fn(async () => "The plan says so");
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
      review: (key) =>
        key === "P1" ? [{ ...high(), rebuttal: "It is still wrong" }] : [],
      // The session ends in the review that follows the decline.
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
    s.user.choose = answer((_title, labels) => {
      rulings++;
      return labels.find((l) => l.startsWith("Decline"));
    });
    s.user.words = vi.fn(async () => "a.txt holds its id on purpose");
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
    expect(s.state("P1")?.state).toBe("active");
    const resumed = await run(s, { until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    // The ruling replays; the review asked again is told what it settled.
    expect(rulings).toBe(1);
    expect(calls("repair", "P1")).toHaveLength(1);
    const reviews = calls("code-review", "P1");
    expect(reviews).toHaveLength(4);
    expect(contextOf(reviews[3])).toEqual(contextOf(reviews[2]));
    expect(reviews[3].prompt).toContain(
      "F1 (high) at a.txt:1: Wrong content Declined by the user: a.txt holds its id on purpose",
    );
  });

  it("commits anyway on the user's ruling, and the deliverable becomes unverified naming the phase", async () => {
    const { agent } = scripted({
      review: (key) => (key === "P1" ? [high()] : []),
    });
    const s = await setup(agent);
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Commit anyway")),
    );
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
      why: "committed anyway at round 1 (stall)",
    });
    expect(report.phases[0].unresolved.map((f) => f.id)).toEqual(["F1"]);
    // Final acceptance passes, but the deliverable only goes down.
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(
      loadDecisions(s.repo, s.key).find(
        (d) => d.source === "P1 round 1 (stall)",
      )?.decision,
    ).toBe("Commit anyway; the deliverable is unverified");
  });

  /** A repair that changes nothing and answers with `summary`. */
  const idleRepair = (summary: string) => (request: StageScriptRequest) =>
    request.stage === "repair"
      ? {
          message: "feat: unchanged",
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
    s.user.choose = answer(
      (_title, labels) =>
        labels.find((l) => l.startsWith("Accept it as known red")) ??
        labels.find((l) => l.startsWith("Block")),
    );
    s.user.words = vi.fn(async () => "The existing failure");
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
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels.find((l) => l.startsWith("Accept it as known red"));
    });
    s.user.words = vi.fn(async () => "The existing failure");
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    expect(asked).toHaveLength(1);
    expect(calls("repair", "P2")).toHaveLength(0);
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "verified",
    });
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
        answer((_title, labels) => {
          // Written, and then the process is gone.
          spy.mockImplementationOnce((...args) => {
            real(...args);
            throw new Error("gone");
          });
          return labels.find((l) => l.startsWith("Accept it as known red"));
        }),
      );
      s.user.choose = choose;
      s.user.words = async () => "Both were red before";
      const { outcome } = await run(s, { until: "P1" });
      spy.mockRestore();
      expect(outcome.reason).toContain("gone");
      expect(journal(s, "ruling")).toEqual([]);
      expect(loadRecords(s.repo, s.key).baseline).toHaveLength(
        at === "addBaseline" ? 1 : 2,
      );

      expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
      expect(choose).toHaveBeenCalledTimes(1);
      const [{ id }] = journal(s, "user-answer").map(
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
    s.user.choose = answer((title, labels) => {
      asked.push([title, ...labels]);
      return labels.find((l) => l.startsWith("Accept it as known red"));
    });
    s.user.words = vi.fn(async () => "lint was red before this objective");
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    // One ruling, in P1, once its repair left the check failing again.
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toMatch(
      /^P1 Create a · round 1: a check fails again\n[\s\S]*The repair says it is red at the base too: lint — exits 1 on every tree, this one's parent included$/,
    );
    expect(asked[0].slice(1).map((l) => l.split(" — ")[0])).toEqual(
      rulingChoices(
        {
          id: "round-1",
          round: 1,
          kind: "check",
          reason: "r",
          findings: [],
          stuck: true,
        },
        { failing: ["lint"], atBase: [{ check: "lint", description: "d" }] },
      ).map((c) => c.label),
    );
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
      "## Accepted red checks\n\nThe user accepted these failures: they do not gate this change",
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
    const sendMessage = vi.fn();
    const ctx = Object.assign(s.ctx, {
      isIdle: () => true,
      sessionManager: { getSessionId: () => "session" },
    });
    const executor = new LoopExecutor(s.pi, {
      ask: s.ask,
      agent: scriptRunner(agent),
      decisions: new CheckDecisions({ sendMessage }),
      preflight: async () => {},
    });
    const start = async () => {
      loop = await executor.start(ctx, s.repo, s.key, { until: "P1" });
      return loop;
    };
    await (await start()).done;
    expect(rounds(s)).toEqual([["F3", "reviewed"]]);

    // Stopped again while the ruling waits: the resume asks the same.
    const waits = vi.fn(async (_title: string, _labels: string[]) => undefined);
    s.user.choose = waits;
    const waiting = await start();
    await vi.waitFor(() => expect(waits).toHaveBeenCalledOnce(), 20_000);
    waiting.stop("now");
    await waiting.done;
    const asked: Array<[string, string[]]> = [];
    s.user.choose = answer((title, labels) => {
      asked.push([title, labels]);
      return labels.find((l) => l.startsWith("Carry on"));
    });
    s.user.words = vi.fn(async () => "red upstream");
    await (await start()).done;
    expect(s.state("P1")?.state).toBe("active");
    expect((await (await start()).done).done).toEqual(["P1"]);

    expect(asked).toHaveLength(1);
    expect(asked[0]).toEqual(waits.mock.calls[0].slice(0, 2));
    expect(asked[0][0]).toContain(
      "The last repair changed nothing and the same checks are still red, so another repair round is not offered.",
    );
    expect(asked[0][1].map((l) => l.split(/[ :]/)[0])).toEqual([
      "Carry",
      "Block",
    ]);
    expect(sendMessage).not.toHaveBeenCalled();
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

  it("runs the checks again over an unchanged tree, and commits it on its review once they pass", async () => {
    const { agent, calls } = scripted({ hook: idleRepair("Lint is flaky") });
    const flaky = fs.mkdtempSync(path.join(os.tmpdir(), "orca-flaky-"));
    cleanups.push(() => fs.rmSync(flaky, { recursive: true }));
    const s = await setup(agent, {
      lint: `test -f '${flaky}/ran' || { touch '${flaky}/ran'; false; }`,
    });
    s.user.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.user.choose).not.toHaveBeenCalled();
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
    s.user.choose = answer((_title, labels) => {
      asked.push(labels);
      return labels[0];
    });
    s.user.words = vi.fn(async () => "red upstream");
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(asked.map((labels) => labels[0].split(/[ :]/)[0])).toEqual([
      "Continue",
      "Carry",
    ]);
    expect(calls("repair", "P1")).toHaveLength(2);
    expect(calls("code-review", "P1")).toHaveLength(1);
  });

  it("reviews an unchanged tree again when the repair declined a finding", async () => {
    const { agent, calls } = scripted({
      review: (_key, round) => (round === 0 ? [low] : []),
      declines: () => [{ finding: "F3", reason: "It is meant so" }],
    });
    const s = await setup(agent, { lint: "false" });
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Carry on")),
    );
    s.user.words = vi.fn(async () => "red upstream");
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

  it("reviews an unchanged tree again when the user answered the repair, also after a stop", async () => {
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
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Carry on")),
    );
    s.user.words = vi.fn(async () => "Yes, keep it");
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
      s.user.choose = answer((title, labels) => {
        asked.push([title.split("\n")[0], ...labels]);
        return labels.find((l) =>
          l.startsWith(asked.length === 1 ? "Accept it as known red" : "Block"),
        );
      });
      s.user.words = vi.fn(async () => "red before the objective");
      await run(s);
      expect(s.state(id)?.state).toBe("blocked");
      expect(asked).toHaveLength(2);
      const round = id === "P1" ? 3 : 2;
      expect(asked[1][0]).toContain(`round ${round}: a check fails again`);
      expect(asked[1].slice(1).map((l) => l.split(/[ :]/)[0])).toEqual([
        "Carry",
        "Block",
      ]);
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
      answer((title, labels) =>
        labels.find((l) =>
          l.startsWith(title.startsWith("P1") ? "Accept it" : "Carry on"),
        ),
      ),
    );
    s.user.choose = choose;
    s.user.words = vi.fn(async () => "red before the objective");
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
  });

  it("repairs a red check that only a refused commit's repair came after, before it offers no repair", async () => {
    const { agent, calls } = scripted({
      review: (_key, round) => (round < 2 ? [high()] : []),
      hook: idleRepair("Could not fix it"),
    });
    const s = await setup(agent, { lint: "false" });
    preCommit(s, "exit 1");
    const asked: string[][] = [];
    s.user.choose = answer((title, labels) => {
      asked.push([title.split("\n")[0], ...labels]);
      return labels.find((l) =>
        l.startsWith(asked.length === 1 ? "Commit anyway" : "Block"),
      );
    });
    await run(s, { until: "P1" });
    // The hook's repair was handed the hook's output alone.
    expect(calls("repair", "P1").map((r) => contextOf(r).checks[0].id)).toEqual(
      ["A1", "commit-hook", "A1"],
    );
    expect(asked).toHaveLength(2);
    expect(asked[1][0]).toContain("round 3: a check fails again");
    expect(asked[1].some((l) => l.startsWith("Continue"))).toBe(false);
  });

  it("offers the baseline only when the repair says the check is red at the base; carrying on is per phase and restored by a passing final acceptance", async () => {
    const { agent, calls } = scripted({ hook: idleRepair("Could not fix it") });
    const s = await setup(agent, { lint: "test -f b.txt" });
    const asked: string[][] = [];
    s.user.choose = answer((title, labels) => {
      asked.push([title, ...labels]);
      return labels.find((l) => l.startsWith("Carry on with it red"));
    });
    s.user.words = vi.fn(async () => "lint is broken upstream");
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

  it("keeps a commit anyway permanent: a passing final acceptance restores nothing", async () => {
    const { agent } = scripted({
      hook: idleRepair("Could not fix it"),
      review: (key) => (key === "P2" ? [high()] : []),
    });
    const s = await setup(agent, { lint: "test -f b.txt" });
    s.user.choose = answer((title, labels) =>
      labels.find((l) =>
        l.startsWith(title.startsWith("P1") ? "Carry on" : "Commit anyway"),
      ),
    );
    s.user.words = vi.fn(async () => "lint is broken upstream");
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "unverified",
      phase: "P1",
      commit: s.state("P1")?.commit,
      why: "committed with check lint red, accepted for the phase",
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
    s.user.choose = answer((_title, labels) => {
      rulings++;
      return labels.find((l) => l.startsWith("Accept it as known red"));
    });
    s.user.words = vi.fn(async () => "red before the objective");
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
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels.find((l) => l.startsWith("Accept it as known red"));
    });
    s.user.words = vi.fn(async () => "red before the objective");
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
      "## Accepted red checks\n\nThe user accepted these failures. They are not yours to fix",
    );
    expect(calls("repair", "P1")[0].prompt).toContain(
      "say so in your summary on a line of its own: `Red at base: <check id> —",
    );
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "verified",
    });
  });

  /** Installs `script` as the repository's pre-commit hook. */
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
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels[0];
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
    s.user.choose = vi.fn(async () => undefined);
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(s.user.choose).not.toHaveBeenCalled();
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
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Block")),
    );
    await run(s, { until: "P1" });
    // No reviewer had seen the tree the hook refused.
    expect(rounds(s)).toEqual([
      ["F3", "reviewed"],
      ["", "unreviewed"],
      ["", "reviewed"],
    ]);
    expect(contextOf(calls("code-review", "P1")[1]).diff).toContain("+bad");
  });

  it("puts a second refused commit to the user, who cannot commit over the hook", async () => {
    const { agent, calls } = scripted({ repair: () => "bad again\n" });
    const s = await setup(agent);
    preCommit(s, 'echo "hook says no"; exit 1');
    const asked: string[][] = [];
    s.user.choose = answer((title, labels) => {
      asked.push([title, ...labels]);
      return labels.find((l) => l.startsWith("Block"));
    });
    const base = git(s.worktree, "rev-parse", "HEAD");
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toMatch(
      /^P1 Create a · round 1: the commit was refused again\n/,
    );
    expect(asked[0][0]).toContain("hook says no");
    expect(asked[0].slice(1)).toEqual([
      "Continue: one more repair round",
      "Block: open a decision and stop the build",
    ]);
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
    s.user.choose = answer((title, labels) => {
      asked.push([title, ...labels]);
      return labels.find((l) => l.startsWith("Block"));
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
    expect(asked[0].slice(1)).toEqual([
      "Continue: one more repair round",
      "Block: open a decision and stop the build",
    ]);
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

  it("reports a repair's decline of the empty change at the empty stop, not as a dispute", async () => {
    const { agent } = scripted({
      declines: () => [
        { finding: "empty-change", reason: "An earlier phase wrote it" },
      ],
    });
    const s = await setup(agent);
    alreadyDone(s);
    const asked: string[] = [];
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels.find((l) => l.startsWith("Block"));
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
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return labels[0];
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

  it("blocks the phase on an open decision and stops the loop", async () => {
    const { agent, calls } = scripted({
      review: (key) => (key === "P1" ? [high()] : []),
    });
    const s = await setup(agent);
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Block")),
    );
    const { outcome } = await run(s);
    const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
    expect(open).toMatchObject({ source: "P1 round 1 (stall)" });
    expect(open?.question).toMatch(/^P1 is blocked: /);
    expect(s.state("P1")).toMatchObject({
      state: "blocked",
      blockedOn: open?.id,
    });
    expect(s.state("P2")?.state).toBe("pending");
    expect(calls("implement", "P2")).toHaveLength(0);
    expect(outcome.reason).toMatch(/^P1 is blocked on D2/);
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("blocked");
    expect(loadReport(s.repo, s.key).phases[0]).toMatchObject({
      id: "P1",
      rounds: 2,
    });
    expect(loadReport(s.repo, s.key).phases[0].commit).toBeUndefined();
    // P2 is independent of P1 and the tree is clean, yet no phase starts
    // while P1 is blocked: what it waits on may change P2's scope.
    git(s.worktree, "reset", "--hard");
    git(s.worktree, "clean", "-fd");
    const refusal = `P1 is blocked on ${open?.id}: no phase starts while one is blocked. Decide ${open?.id} in the discussion, then /obj start retries the unchanged phase`;
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      refusal,
    );
    await expect(
      s.executor.start(s.ctx, s.repo, s.key, { until: "P2" }),
    ).rejects.toThrow(refusal);
    expect(s.state("P2")?.state).toBe("pending");
    expect(calls("implement", "P2")).toHaveLength(0);
  });

  it("restarts a settled block at implement with the existing edits and round decision", async () => {
    const { agent, calls } = scripted({
      review: (_key, n) => (n < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Block")),
    );
    await run(s, { until: "P1" });
    const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
    if (!open) throw new Error("missing block");
    expect(fs.readFileSync(path.join(s.worktree, "a.txt"), "utf8")).toContain(
      "P1",
    );
    saveDecision(s.repo, s.key, {
      ...open,
      state: "decided",
      decision: "Keep the uppercase token",
    });
    const resumed = await run(s, { until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    expect(calls("implement", "P1")).toHaveLength(2);
    expect(calls("implement", "P1")[1].prompt).toContain(
      "Keep the uppercase token",
    );
    expect(s.state("P1")?.state).toBe("done");
  });

  it("adds an ad-hoc phase, validated but not confirmed, and runs it first without the planner", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    const fields = {
      title: "Add notes",
      goal: "notes.txt exists",
      design: [],
      acceptance: [
        {
          id: "N1",
          command: "test",
          args: ["-f", "notes.txt"],
          timeout: 10000,
        },
      ],
    };
    await expect(
      s.executor.start(s.ctx, s.repo, s.key, {
        adHoc: { ...fields, requirements: ["R9"] },
      }),
    ).rejects.toThrow(/does not validate[\s\S]*R9/);
    await expect(
      s.executor.start(s.ctx, s.repo, s.key, {
        adHoc: {
          ...fields,
          acceptance: [{ ...fields.acceptance[0], id: "A1" }],
        },
      }),
    ).rejects.toThrow(/does not validate/);
    // It names the design points it realizes, and they must exist.
    await expect(
      s.executor.start(s.ctx, s.repo, s.key, {
        adHoc: { ...fields, design: ["G7", "G9"] },
      }),
    ).rejects.toThrow(/does not validate[\s\S]*unknown design point G9/);
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
    // Nor is it added once the point was removed from the spec while the loop
    // checked its models.
    const racing = new LoopExecutor(s.pi, {
      ask: s.ask,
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
  /** Answers every ruling on final acceptance with the label starting `choice()`. */
  const ruling = (s: Setup, choice: () => string) => {
    const asked: string[][] = [];
    s.user.choose = answer((title, labels) => {
      asked.push([title, ...labels.map((l) => l.split(" — ")[0])]);
      return labels.find((l) => l.startsWith(choice()));
    });
    return asked;
  };

  it("puts a gap to the user: a stop records nothing and the next loop verifies again, an accept settles it as delivered", async () => {
    const { agent, calls } = scripted({ unmet: ["R2"] });
    const s = await setup(agent);
    let choice = "Stop";
    const asked = ruling(s, () => choice);
    const { outcome } = await run(s);
    expect(outcome).toMatchObject({
      done: ["P1", "P2"],
      reason:
        "Final acceptance failed: R2 unmet. The next /obj start runs it again",
      level: "warning",
    });
    // A gap is no regression: no fix phase is offered or added.
    expect(asked).toEqual([
      [
        "Final acceptance after P2 failed\nR2 unmet",
        "Discuss: open a decision and stop the build",
        "Accept: the outcome is delivered as it stands",
        "Stop: record nothing; the next /obj start runs final acceptance again",
      ],
    ]);
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
    expect(finals(s)).toEqual([]);
    expect(loadDecisions(s.repo, s.key).map((d) => d.source)).toEqual([
      "discussion",
    ]);
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "verified",
    });
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("verify");
    // It verifies only the committed tip: a dirty tree is refused, unrun.
    fs.writeFileSync(path.join(s.worktree, "stray.txt"), "stray\n");
    expect(await refusal(s)).toMatch(
      /^The objective worktree has uncommitted changes \(stray\.txt\): final acceptance checks only the committed tip and did not run/,
    );
    expect(calls("verify")).toHaveLength(1);
    fs.rmSync(path.join(s.worktree, "stray.txt"));
    // The next loop runs all of it again, and asks again.
    choice = "Accept";
    const again = await run(s);
    expect(calls("verify")).toHaveLength(2);
    expect(asked).toHaveLength(2);
    expect(again.outcome.reason).toBe(
      "Every phase is done; final acceptance failed and was accepted as it is: R2 unmet",
    );
    expect(finals(s).map((e) => e.data)).toEqual([
      {
        commit: s.state("P2")?.commit,
        passed: false,
        intent: expect.any(String),
      },
    ]);
    expect(
      loadDecisions(s.repo, s.key).find((d) => d.source === FINAL),
    ).toMatchObject({
      state: "decided",
      question: "Final acceptance after P2 failed: R2 unmet",
      decision: "Accept: the outcome is delivered as it stands",
    });
    expect(loadReport(s.repo, s.key).deliverable).toMatchObject({
      state: "unverified",
    });
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("idle");
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "Every phase is done; nothing to run",
    );
  });

  it("puts a design point the tip does not deliver to the user as a spec gap, never to a fix phase", async () => {
    const { agent } = scripted({ unmet: ["G7"] });
    const s = await setup(agent);
    const asked = ruling(s, () => "Stop");
    const { outcome } = await run(s);
    expect(outcome.reason).toBe(
      "Final acceptance failed: spec: G7 Own name. The next /obj start runs it again",
    );
    expect(asked).toEqual([
      [
        "Final acceptance after P2 failed\nspec: G7 Own name",
        "Discuss: open a decision and stop the build",
        "Accept: the outcome is delivered as it stands",
        "Stop: record nothing; the next /obj start runs final acceptance again",
      ],
    ]);
    expect(s.plan()?.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
  });

  it("opens a decision to discuss a failed final acceptance, and verifies again once it is decided", async () => {
    const script: Script = { unmet: ["R2"] };
    const { agent, calls } = scripted(script);
    const s = await setup(agent);
    ruling(s, () => "Discuss");
    const { outcome } = await run(s);
    const open = loadDecisions(s.repo, s.key).find((d) => d.source === FINAL);
    expect(open).toMatchObject({
      state: "open",
      question:
        "Final acceptance after P2 failed: R2 unmet. How should the objective go on?",
    });
    expect(outcome.reason).toBe(
      `Final acceptance failed: R2 unmet. ${open?.id} is open: decide it, and ask for a changed plan if it takes one; /obj start runs final acceptance again`,
    );
    expect(finals(s)).toEqual([]);
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("discussing");
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      `Decision ${open?.id} is open`,
    );
    saveDecision(s.repo, s.key, {
      ...(open as NonNullable<typeof open>),
      state: "decided",
      decision: "b.txt is delivered as it is",
    });
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("verify");
    script.unmet = [];
    const again = await run(s);
    expect(again.outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    // The verifier is told what the discussion decided.
    expect(calls("verify")).toHaveLength(2);
    expect(calls("verify")[1].prompt).toContain("b.txt is delivered as it is");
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
    const asked = ruling(s, () => "Stop");
    const { loop, outcome } = await run(s);
    expect(asked).toEqual([]);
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
    ).toEqual({ id: "P3", source: "verify" });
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
      JSON.parse(calls("verify")[1].prompt).context.checks.map(
        (c: { id: string }) => c.id,
      ),
    ).toEqual(["lint", "e2e", "A1", "A2", "final"]);
    expect(
      fs.readFileSync(path.join(objectiveDir(s.repo, s.key), "phases.md"), {
        encoding: "utf8",
      }),
    ).toContain("· fix, from final acceptance");
  });

  it("keeps a design gap the verifier reports as a blocker out of the unasked fix phase", async () => {
    const script: Script = {
      ...regressing((_id, cwd) => {
        // Seen by the next acceptance as settled.
        script.blockers = [];
        fs.writeFileSync(path.join(cwd, "a.txt"), "restored\n");
      }),
      blockers: [
        "G7 is not delivered: b.txt does not name itself",
        "a.txt is gone",
      ],
    };
    const { agent, calls } = scripted(script);
    const s = await setup(agent);
    const asked = ruling(s, () => "Stop");
    const { outcome } = await run(s);
    expect(asked).toEqual([]);
    const p3 = s.state("P3");
    expect(p3?.goal).toContain("The verifier said: a.txt is gone");
    expect(p3?.goal).not.toContain("b.txt does not name itself");
    for (const request of [
      ...calls("implement", "P3"),
      ...calls("code-review", "P3"),
    ])
      expect(request.prompt).not.toContain("b.txt does not name itself");
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
  });

  it("runs the fix phase its own final acceptance added under a build approval", async () => {
    const { agent } = scripted(
      regressing((_id, cwd) =>
        fs.writeFileSync(path.join(cwd, "a.txt"), "restored\n"),
      ),
    );
    const s = await setup(agent, { plan: false });
    const planned = await planAnswered(
      {
        ctx: s.ctx,
        exec,
        repo: s.repo,
        scopes: new Set(),
        agent: async (r) =>
          (r.stage === "planner" ? draft() : { findings: [] }) as never,
      },
      s.key,
      "1",
    );
    if (planned.status !== "installed" || !planned.approval)
      throw new Error("Missing approval");
    const { outcome } = await run(s, { approval: planned.approval });
    expect(outcome).toMatchObject({
      done: ["P1", "P2", "P3"],
      reason: "Every phase is done and final acceptance passed",
    });
  });

  it("asks the user before fixing a regression when the verifier also found a conflict, and keeps the conflict out of the fix", async () => {
    const script: Script = {
      ...regressing((_id, cwd) =>
        fs.writeFileSync(path.join(cwd, "a.txt"), "restored\n"),
      ),
      blockers: [
        "conflict: G7 vs D1 — the code follows D1",
        "b.txt is thinner than the outcome reads",
      ],
    };
    const { agent, calls } = scripted(script);
    const s = await setup(agent);
    const asked = ruling(s, () => {
      // Settled by the user before the fix phase runs.
      script.blockers = [];
      return "Fix it";
    });
    const { outcome } = await run(s);
    // Not unasked: a fix phase must not pick a side of the conflict.
    expect(asked).toEqual([
      [
        "Final acceptance after P2 failed\ncheck A1; check final; conflict: G7 vs D1 — the code follows D1; b.txt is thinner than the outcome reads",
        "Fix it: add a fix phase and run it",
        "Discuss: open a decision and stop the build",
        "Accept it as it is (the deliverable becomes unverified)",
        "Stop: record nothing; the next /obj start runs final acceptance again",
      ],
    ]);
    const p3 = s.state("P3");
    expect(p3).toMatchObject({ source: "verify", design: ["G7"] });
    // The fix restores the commands; the conflict is no guidance for it.
    expect(p3?.goal).toContain(
      "The verifier said: b.txt is thinner than the outcome reads",
    );
    expect(p3?.goal).not.toContain("conflict");
    expect(p3?.goal).not.toContain("D1");
    // Nor is the ruling that recorded the failure direction for it: the
    // fix's stages never read the conflict.
    const sent = [...calls("implement", "P3"), ...calls("code-review", "P3")];
    expect(sent.length).toBeGreaterThan(1);
    for (const request of sent) {
      expect(request.prompt).not.toContain("conflict");
      expect(request.prompt).not.toContain("Final acceptance after P2 failed");
    }
    expect(outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
  });

  it("puts what the verifier left unjudged to the user by id, rather than failing the step", async () => {
    const { agent } = scripted({
      hook: (request) =>
        request.stage === "verify" ? { coverage: [], blockers: [] } : undefined,
    });
    const s = await setup(agent);
    const asked = ruling(s, () => "Stop");
    const { outcome } = await run(s);
    expect(asked).toEqual([
      [
        "Final acceptance after P2 failed\nR1 unmet; R2 unmet; spec: G7 Own name",
        "Discuss: open a decision and stop the build",
        "Accept: the outcome is delivered as it stands",
        "Stop: record nothing; the next /obj start runs final acceptance again",
      ],
    ]);
    expect(outcome.reason).toBe(
      "Final acceptance failed: R1 unmet; R2 unmet; spec: G7 Own name. The next /obj start runs it again",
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

  it("asks once the acceptance after a fix phase fails again: fix it adds another fix phase", async () => {
    const { script, e2e } = flagged();
    const { agent } = scripted(script);
    const s = await setup(agent, { e2e });
    const asked = ruling(s, () => "Fix it");
    const { outcome } = await run(s);
    expect(asked).toEqual([
      [
        "Final acceptance after P3 failed again\ncheck e2e",
        "Fix it: add a fix phase and run it",
        "Discuss: open a decision and stop the build",
        "Accept it as it is (the deliverable becomes unverified)",
        "Stop: record nothing; the next /obj start runs final acceptance again",
      ],
    ]);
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
    expect(
      loadDecisions(s.repo, s.key).find(
        (d) => d.source === "final acceptance after P3",
      ),
    ).toMatchObject({
      state: "decided",
      decision: "Fix it: add a fix phase and run it",
    });
  }, 15000);

  // Three loops over real git: near the default timeout on a loaded machine.
  it("keeps an explicitly accepted defect visible after an unrelated later pass", {
    timeout: 20000,
  }, async () => {
    const { script, e2e } = flagged();
    const { agent } = scripted(script);
    const s = await setup(agent, { e2e });
    ruling(s, () => "Accept");
    const { outcome } = await run(s);
    expect(outcome).toMatchObject({
      done: ["P1", "P2", "P3"],
      reason:
        "Every phase is done; final acceptance failed and was accepted as it is: check e2e",
    });
    const tip = s.state("P3")?.commit;
    const unverified = {
      phase: "P3",
      commit: tip,
      why: "final acceptance failed: check e2e",
    };
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "unverified",
      ...unverified,
    });
    expect(finals(s).map((e) => e.data)).toEqual([
      { commit: tip, passed: false, intent: expect.any(String) },
    ]);
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("idle");
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "Every phase is done; nothing to run",
    );
    // An ad-hoc phase lowers the flag: the acceptance after it passes.
    const later = await run(s, {
      adHoc: {
        title: "Add notes",
        goal: "notes.txt exists",
        design: [],
        acceptance: [
          {
            id: "N1",
            command: "test",
            args: ["-f", "notes.txt"],
            timeout: 10000,
          },
        ],
      },
    });
    expect(later.outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "unverified",
      ...unverified,
    });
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
      adHoc: {
        title: "Add notes",
        goal: "notes.txt exists",
        design: ["G7"],
        acceptance: [
          {
            id: "N1",
            command: "test",
            args: ["-f", "notes.txt"],
            timeout: 10000,
          },
        ],
      },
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
    const fields = (title: string, id: string) => ({
      title,
      goal: "notes.txt exists",
      design: [],
      acceptance: [
        { id, command: "test", args: ["-f", "notes.txt"], timeout: 10000 },
      ],
    });
    const rows: string[][] = [];
    let checked = 0;
    const executor = new LoopExecutor(s.pi, {
      ask: s.ask,
      agent: scriptRunner(agent),
      preflight: async (_ctx, manifest) => {
        rows.push(Object.keys(manifest.options.models).sort());
        checked += 1;
        // Another writer takes P3 while this loop's rows are checked.
        if (checked === 1) addAdHocPhase(s.repo, s.key, fields("Theirs", "T1"));
      },
    });
    const adHoc = fields("Add notes", "N1");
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
      ask: s.ask,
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
      generation: 7,
      item: { id: "P1", design: [{ id: "G7" }] },
    });
    expect(calls("implement", "P1")).toHaveLength(1);
  });

  it.each(["Discuss", "Accept"])(
    "records no ruling on a final acceptance whose spec changed while it ran: %s",
    async (choice) => {
      const { agent } = scripted({ unmet: ["R2"] });
      const s = await setup(agent);
      const decisions = () => loadDecisions(s.repo, s.key).length;
      let before = 0;
      // The spec changes while the user reads the question.
      const asked = ruling(s, () => {
        before = decisions();
        updateObjective(s.repo, s.key, {
          design: [
            { id: "G7", title: "Own name", text: "Each file names its path" },
          ],
        });
        return choice;
      });
      const { outcome } = await run(s);
      expect(asked).toHaveLength(1);
      expect(outcome).toMatchObject({
        reason: expect.stringContaining(
          "The spec or a decision changed during final acceptance",
        ),
        level: "warning",
      });
      expect(decisions()).toBe(before);
      expect(finals(s)).toEqual([]);
      expect(loadRecords(s.repo, s.key).verification.pending).toBe(true);
      // Nothing blocks the next loop, which judges the spec as it is and asks.
      await run(s);
      expect(asked).toHaveLength(2);
    },
  );

  it("does not put to the user a failure of the spec as it was", async () => {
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
    const asked = ruling(s, () => "Accept");
    const { outcome } = await run(s);
    expect(asked).toEqual([]);
    expect(outcome.reason).toContain(
      "The spec or a decision changed during final acceptance",
    );
    expect(finals(s)).toEqual([]);
  });

  it("gives a later final acceptance no ruling of an earlier one as direction", async () => {
    const { agent, calls } = scripted({ unmet: ["R2"] });
    const s = await setup(agent);
    ruling(s, () => "Accept");
    await run(s);
    updateObjective(s.repo, s.key, {
      design: [
        { id: "G7", title: "Own name", text: "Each file names its path" },
      ],
    });
    await run(s);
    // Each acceptance's ruling is its own decision, the same failure or not.
    expect(
      loadDecisions(s.repo, s.key).filter((d) => d.source === FINAL),
    ).toHaveLength(2);
    expect(calls("verify")).toHaveLength(2);
    const prompt = calls("verify")[1].prompt;
    expect(prompt).toContain("Each file names its path");
    expect(prompt).not.toContain("Final acceptance after P2 failed");
    expect(prompt).not.toContain("Accept: the outcome is delivered");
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
      /^Final acceptance: pending \(last passed on [a-f0-9]{7}; the spec or a decision changed since\); \/obj start runs it$/,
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

  it("leaves an interrupted final acceptance behind once its spec is obsolete", async () => {
    const { agent, calls } = scripted({ unmet: ["R2"] });
    const s = await setup(agent);
    let choice = "nothing";
    ruling(s, () => choice);
    // Interrupted with its spec frozen: stopped while the ruling waited.
    const loop = await s.executor.start(s.ctx, s.repo, s.key);
    await vi.waitFor(() => expect(loop.waiting()).toBe(true), 20_000);
    loop.stop("now");
    await loop.done;
    updateObjective(s.repo, s.key, {
      design: [
        { id: "G7", title: "Own name", text: "Each file names its path" },
      ],
    });
    choice = "Stop";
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

  it("asks again, without running the checks twice, when the build stopped while the ruling on final acceptance waited", async () => {
    const { agent, calls } = scripted({ unmet: ["R2"] });
    const s = await setup(agent);
    let choice = "nothing";
    const asked = ruling(s, () => choice);
    const loop = await s.executor.start(s.ctx, s.repo, s.key);
    await vi.waitFor(() => expect(loop.waiting()).toBe(true), 20_000);
    // Without a phase under way, it is read off the final attempt.
    expect(buildOf(s.repo, s.key)?.asks?.title).toBe(
      "Final acceptance after P2 failed",
    );
    loop.stop("now");
    expect((await loop.done).reason).toContain(
      "Stopped during final acceptance",
    );
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("verify");
    choice = "Stop";
    await run(s);
    expect(asked).toHaveLength(2);
    expect(calls("verify")).toHaveLength(1);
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
    });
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

  it("puts the implementer's questions to the user and runs it again with the answers, each a decided decision later stages are told", async () => {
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
    const words = vi.fn(async (title: string) =>
      title.includes("Upper") ? "Lower" : "Spaces",
    );
    s.user.words = words;
    const { outcome } = await run(s);
    expect(outcome.done).toEqual(["P1", "P2"]);
    expect(words.mock.calls.map(([title]) => title)).toEqual([
      "P1 · the implementer asks (1 of 2): Upper or lower case?",
      "P1 · the implementer asks (2 of 2): Tabs or spaces?",
    ]);
    // The first turn is told how to reach the user, and has a status to do it with.
    const [first, second] = calls("implement", "P1");
    expect(calls("implement", "P1")).toHaveLength(2);
    expect(propertiesOf(first)).not.toHaveProperty("blockers");
    expect(propertiesOf(first)).toHaveProperty("status");
    expect(contextOf(first).asking).toContain("needs_input");
    expect(contextOf(first).smallerScope).not.toContain("blocker");
    expect(first.prompt).not.toContain("## Answered by the user");
    // The second is a step of its own with the answers, over the tree as it was left.
    const answers = [
      { question: "Upper or lower case?", answer: "Lower" },
      { question: "Tabs or spaces?", answer: "Spaces" },
    ];
    expect(contextOf(second)).toMatchObject({
      answers,
      progress: "Wrote half of a.txt",
    });
    expect(second.prompt).toContain("## Answered by the user");
    expect(second.prompt).toContain("- Upper or lower case? → Lower");
    expect(second.prompt).toContain(
      "What it said it had done: Wrote half of a.txt",
    );
    // Each answer is a decided decision of the phase.
    const decided = loadDecisions(s.repo, s.key).filter(
      (d) => d.source === "P1 (implementer question)",
    );
    expect(decided).toMatchObject([
      { state: "decided", question: answers[0].question, decision: "Lower" },
      { state: "decided", question: answers[1].question, decision: "Spaces" },
    ]);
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
    expect(repair.prompt).toContain("## Reaching the user");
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

  it.each(["a block", "a question left for later"])(
    "finds the decision of %s that was cut off, though it is settled since",
    async (what) => {
      const later = what !== "a block";
      let turns = 0;
      const { agent } = scripted({
        review: (key, round) =>
          !later && key === "P1" && turns < 2 && round < 2 ? [high()] : [],
        hook: (request, context) => {
          if (request.stage !== "implement" || itemOf(context) !== "P1")
            return undefined;
          writeA(request, "P1\n");
          return stageAnswer(
            turns++ === 0 && later
              ? { status: "needs_input", questions: ["Tabs or spaces?"] }
              : {},
          );
        },
      });
      const s = await setup(agent);
      const save = objectiveStore.saveDecision;
      const saving = vi.spyOn(objectiveStore, "saveDecision");
      const cutOff = () =>
        saving.mockImplementationOnce((...args) => {
          save(...args);
          throw new Error("gone");
        });
      s.user.choose = answer((_title, labels) => {
        cutOff();
        return labels.find((l) => l.startsWith("Block"));
      });
      s.user.words = async () => {
        cutOff();
        return undefined;
      };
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
      expect(again.outcome.reason).toBe(
        `P1 is blocked on ${open.id}; it is settled: /obj start goes on`,
      );
      expect(raised()).toMatchObject([{ id: open.id, state: "decided" }]);
      expect((await run(s, { until: "P1" })).outcome.done).toEqual(["P1"]);
      expect(raised()).toHaveLength(1);
    },
  );

  it("gives the agent what the user wrote, as what binds, and the conversation's reading of it beside that", async () => {
    let turns = 0;
    const { agent, calls } = scripted({
      hook: (request, context) => {
        if (request.stage !== "implement" || itemOf(context) !== "P1")
          return undefined;
        writeA(request, "P1\n");
        return stageAnswer(
          turns++ === 0
            ? { status: "needs_input", questions: ["Tabs or spaces?"] }
            : {},
        );
      },
    });
    const s = await setup(agent);
    // They talked it through before: what counts comes last.
    const words = `${"But why? ".repeat(60)}\n\nthe second one`;
    const executor = new LoopExecutor(s.pi, {
      agent: scriptRunner(agent),
      preflight: async () => {},
      ask: async () => ({ words, reading: "Spaces" }),
    });
    const loop = await executor.start(s.ctx, s.repo, s.key, { until: "P1" });
    expect((await loop.done).done).toEqual(["P1"]);
    const said = `The user wrote: ${JSON.stringify(words)}. That binds. The conversation reads it as: "Spaces"`;
    const [, second] = calls("implement", "P1");
    expect(second.prompt).toContain(`- Tabs or spaces? → ${said}`);
    expect(second.prompt).toContain("those words are what binds");
    expect(calls("code-review", "P1")[0].prompt).toContain(said);
    expect(journal(s, "user-answer").map((e) => e.data)).toEqual([
      expect.objectContaining({ words, reading: "Spaces" }),
    ]);
    expect(loadDecisions(s.repo, s.key).at(-1)).toMatchObject({
      question: "Tabs or spaces?",
      decision: said,
    });
    expect(s.notices()).toContain(
      `Your answer to “P1 · the implementer asks: Tabs or spaces?”: ${words}\nPassed on with it, as what that means: Spaces`,
    );
  });

  it("asks again what had no answer when the build stopped, and replays the answers on a resume without asking twice", async () => {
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
    // Stopped at the second question.
    const words = vi.fn(async (title: string) => {
      if (title.includes("Upper")) return "Lower";
      loop?.stop("now");
      return "too late";
    });
    s.user.words = words;
    loop = await s.executor.start(s.ctx, s.repo, s.key, { until: "P1" });
    await loop.done;
    expect(s.state("P1")?.state).toBe("active");
    expect(journal(s, "user-answer").map((e) => e.data)).toEqual([
      expect.objectContaining({ words: "Lower" }),
    ]);
    // Only that is asked again; then stopped in the review that follows.
    const again = vi.fn(async () => "Spaces");
    s.user.words = again;
    loop = await s.executor.start(s.ctx, s.repo, s.key, { until: "P1" });
    await loop.done;
    expect(again.mock.calls).toEqual([
      ["P1 · the implementer asks (2 of 2): Tabs or spaces?"],
    ]);
    const resumed = await run(s, { until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    expect(again).toHaveBeenCalledTimes(1);
    expect(calls("implement", "P1")).toHaveLength(2);
    expect(journal(s, "answered")).toHaveLength(1);
    expect(
      loadDecisions(s.repo, s.key).filter(
        (d) => d.source === "P1 (implementer question)",
      ),
    ).toHaveLength(2);
  });

  it("blocks the phase unasked when the implementer judges it unbuildable, on an open decision that says why", async () => {
    const { agent, calls } = scripted({
      hook: (request) =>
        request.stage === "implement"
          ? stageAnswer({
              summary: "a.txt is generated by the build and cannot be written.",
              status: "infeasible",
            })
          : undefined,
    });
    const s = await setup(agent);
    const select = vi.fn(answer());
    s.user.choose = select;
    const { outcome } = await run(s);
    expect(select).not.toHaveBeenCalled();
    const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
    expect(open).toMatchObject({
      source: "P1 (infeasible)",
      question:
        "P1 cannot be built as planned: a.txt is generated by the build and cannot be written. How should it go on?",
    });
    expect(s.state("P1")).toMatchObject({
      state: "blocked",
      blockedOn: open?.id,
    });
    expect(outcome.done).toEqual([]);
    expect(outcome.reason).toMatch(/^P1 is blocked on D2/);
    // Nothing unbuilt is reviewed or repaired, and no later phase starts.
    expect(calls("code-review")).toHaveLength(0);
    expect(calls("repair")).toHaveLength(0);
    expect(calls("implement", "P2")).toHaveLength(0);
  });

  it("puts a repair's question to the user and runs that repair again with the answer; one left for later blocks the phase", async () => {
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
    const words = vi.fn(async (_title: string) => "The id");
    s.user.words = words;
    const { outcome } = await run(s, { until: "P1" });
    expect(outcome.done).toEqual(["P1"]);
    expect(words.mock.calls).toEqual([
      ["P1 · the repair asks: Keep the id or the title in a.txt?"],
    ]);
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

    // P2's repair asks too, and the user leaves it for later.
    repairs = 0;
    s.user.words = async () => undefined;
    const later = await run(s);
    const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
    expect(open).toMatchObject({
      source: "P2 (repair question)",
      question: "Keep the id or the title in a.txt?",
    });
    expect(s.state("P2")).toMatchObject({
      state: "blocked",
      blockedOn: open?.id,
    });
    expect(later.outcome.reason).toMatch(/^P2 is blocked on /);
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
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Accept it as known red")),
    );
    s.user.words = vi.fn(async () => "The trunk broke it");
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
    s.user.choose = answer(
      (_title, labels) =>
        labels.find((l) => l.startsWith("Accept it as known red")) ??
        labels.find((l) => l.startsWith("Block")),
    );
    s.user.words = vi.fn(async () => "The existing failure");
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
    s.user.choose = answer((title, labels) => {
      asked.push(title);
      return (
        labels.find((l) => l.startsWith("Accept it as known red")) ??
        labels.find((l) => l.startsWith("Carry on with it red"))
      );
    });
    s.user.words = vi.fn(async () => "The existing failure");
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
    expect(await refusal(s)).toContain(`git reset --hard ${began}`);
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
        ask: s.ask,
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
    expect(await refusal(s)).toContain(`git reset --hard ${began}`);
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
    expect(await refusal(s)).toContain(`git reset --hard ${commit}`);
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
      ask: s.ask,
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
      ask: s.ask,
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
    expect(refused).toContain("P1 cannot go on from another commit");
    expect(fs.readFileSync(path.join(s.worktree, "a.txt"), "utf8")).toBe(
      "P1\n",
    );
    const said = /\((git stash -u, .*?)\)/.exec(refused ?? "")?.[1] ?? "";
    expect(said).toContain(began);
    const back = () => {
      for (const line of said.split(", "))
        git(s.worktree, ...line.split(" ").slice(1));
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
      { ask: s.ask, agent: scriptRunner(agent), preflight: async () => {} },
    );
    const late = await racing.start(s.ctx, s.repo, s.key);
    expect(await late.done).toEqual({
      done: [],
      level: "warning",
      reason: refused,
    });
    back();
    expect((await run(s)).outcome.done).toEqual(["P1", "P2"]);
    expect(calls("implement", "P1")).toHaveLength(1);
  });

  it("starts nothing in a worktree that got changes while the models were checked, and stops at those of a later moment", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    const stray = path.join(s.worktree, "stray.txt");
    const write = () => fs.writeFileSync(stray, "stray\n");
    const deps = { ask: s.ask, agent: scriptRunner(agent) };
    const racing = new LoopExecutor(s.pi, {
      ...deps,
      preflight: async () => write(),
    });
    const refused = (what: string) =>
      `The objective worktree has uncommitted changes; commit or discard them before ${what} starts`;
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
    });
    fs.rmSync(stray);
    const second = await run(s);
    expect(second.outcome).toMatchObject({ done: ["P2"], level: "warning" });
    expect(second.outcome.reason).toMatch(/\(stray\.txt\): final acceptance/);
    expect(calls("verify")).toHaveLength(0);
    expect(await refusal(s)).toBe(second.outcome.reason);
  });

  it("asks for a new plan when the branch moved under a blocked phase, whose edits stay", async () => {
    const { agent } = scripted({
      review: (_key, n) => (n < 2 ? [high()] : []),
    });
    const s = await setup(agent);
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Block")),
    );
    await run(s, { until: "P1" });
    const open = loadDecisions(s.repo, s.key).find((d) => d.state === "open");
    if (!open) throw new Error("missing block");
    saveDecision(s.repo, s.key, { ...open, state: "decided", decision: "Go" });
    trunk(s, "t.txt");
    onto.rebase(s);
    await expect(run(s)).rejects.toThrow(
      /is no longer on .* where P1 began: .*\. \/obj start plans it again/,
    );
    expect(fs.existsSync(path.join(s.worktree, "a.txt"))).toBe(true);
  });

  it("refuses without checks.json, a usable worktree, or the executor lock", async () => {
    const { agent } = scripted();
    const s = await setup(agent, { checks: false });
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      /No \.orca\/checks\.json.*\/orca doctor/,
    );
    fs.writeFileSync(checksFile(s.repo.root), JSON.stringify(CHECKS));
    fs.writeFileSync(path.join(s.worktree, "stray.txt"), "stray\n");
    await expect(s.executor.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "uncommitted changes; commit or discard them before P1 starts",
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
    expect(logs).toBe(path.join(s.repo.commonDir, "orca", "logs"));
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
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Accept it as known red")),
    );
    s.user.words = vi.fn(async () => "The existing failure");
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
    let loop: ActiveLoop | undefined;
    let stopped = false;
    const { agent, calls } = scripted({
      hook: (request) => {
        if (request.stage === "code-review" && !stopped) {
          stopped = true;
          loop?.stop("now");
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent);
    configure(s, MIXED);
    const checked: unknown[] = [];
    const executor = new LoopExecutor(s.pi, {
      ask: s.ask,
      agent: scriptRunner(agent),
      preflight: async (_ctx, manifest) => {
        checked.push(manifest.options.models);
      },
    });
    loop = await executor.start(s.ctx, s.repo, s.key);
    await loop.done;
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
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Accept it as known red")),
    );
    s.user.words = vi.fn(async () => "The existing failure");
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
      ask: s.ask,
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
      s.user.choose = answer((_title, labels) =>
        labels.find((l) => l.startsWith("Block")),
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
        ask: s.ask,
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
    const outcome = await planAnswered(
      {
        ctx: s.ctx,
        exec,
        repo: s.repo,
        scopes: new Set(),
        agent: async (r) =>
          (r.stage === "planner" ? draft() : { findings: [] }) as never,
      },
      s.key,
      "1",
    );
    if (outcome.status !== "installed" || !outcome.approval)
      throw new Error("Missing approval");
    let checked = 0;
    const executor = new LoopExecutor(s.pi, {
      ask: s.ask,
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
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Block")),
    );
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
    ).toBe(7);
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
    s.user.choose = answer((_title, labels) =>
      labels.find((l) => l.startsWith("Block")),
    );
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
    let loop: ActiveLoop | undefined;
    let stopped = false;
    const { agent, calls } = scripted({
      hook: (request) => {
        if (request.stage === "code-review" && !stopped) {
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
    expect(s.state("P1")).toMatchObject({ state: "active" });
    const attempt = latestAttempt(s.repo, s.key, "P1") ?? "";
    fs.appendFileSync(
      path.join(attempt, "events.jsonl"),
      '{"version":1,"at":"2026-09-01T00:00:00.000Z","type":"final-concluded","data":{"outcome":"x"}}\n',
    );
    const journaled = journalEvents(s.repo, s.key).length;
    const reviews = calls("code-review", "P1").length;
    const adHoc = {
      title: "Add notes",
      goal: "notes.txt exists",
      design: [],
      acceptance: [
        {
          id: "N1",
          command: "test",
          args: ["-f", "notes.txt"],
          timeout: 10000,
        },
      ],
    };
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
      ask: s.ask,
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

  it("starts no final acceptance after a stop that arrived while its rows were being checked", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent);
    const { preflight, reached, release } = held(
      (rows) => "verify" in rows && !("implement" in rows),
    );
    const executor = new LoopExecutor(s.pi, {
      ask: s.ask,
      agent: scriptRunner(agent),
      preflight,
    });
    const loop = await executor.start(s.ctx, s.repo, s.key);
    await reached;
    loop.stop("now");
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
   * request (`finalOnly`, as `/pr create` asks), with that verification
   * interrupted at its verifier: nothing in the records says one is pending.
   */
  const interruptedReverification = async () => {
    let loop: ActiveLoop | undefined;
    let interrupt = false;
    const { agent, calls } = scripted({
      hook: (request) => {
        if (request.stage === "verify" && interrupt) {
          interrupt = false;
          loop?.stop("now");
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent);
    configure(s, MIXED);
    expect((await run(s)).outcome.reason).toBe(
      "Every phase is done and final acceptance passed",
    );
    fs.writeFileSync(path.join(s.worktree, "notes.txt"), "later\n");
    git(s.worktree, "add", "notes.txt");
    git(s.worktree, "commit", "-m", "docs: notes");
    expect(loadRecords(s.repo, s.key).verification.pending).toBe(false);
    interrupt = true;
    loop = await s.executor.start(s.ctx, s.repo, s.key, {
      finalOnly: true,
      resume: true,
    });
    expect((await loop.done).reason).toMatch(
      /^Stopped during final acceptance/,
    );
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
      ask: s.ask,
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
    ).rejects.toThrow(/Older attempt generation.*2d7f11c/);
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
      timeout: 20000,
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
      generation: 7,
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
    ).toMatchObject({ generation: 7, spec: expect.anything() });
    expect(fs.readdirSync(final)).toHaveLength(1);
  }, 30000);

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
      timeout: 20000,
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
  }, 30000);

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
        ask: s.ask,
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
    let loop: ActiveLoop | undefined;
    let stopped = false;
    const { agent } = scripted({
      hook: (request) => {
        if (request.stage === "code-review" && !stopped) {
          stopped = true;
          loop?.stop("now");
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent);
    configure(s, MIXED);
    loop = await s.executor.start(s.ctx, s.repo, s.key);
    await loop.done;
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
      /Older attempt generation.*2d7f11c/,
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
        ask: s.ask,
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

  it("sends the findings, the user's answers and a hook's refusal to the one open session, whose recording holds every turn", async () => {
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
    f.s.user.words = async () => "Lower";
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
    // The user's answer binds the fix turns too.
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
              expect(footer).toContain("P3/3 code-review r1"),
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
    expect(
      events(f.attempt("P1")).filter((e) => e.type === "revalidated"),
    ).toEqual([]);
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

  it("resumes a revalidated phase that was interrupted again in its fix turn", async () => {
    let loop: ActiveLoop | undefined;
    let crashes = 0;
    let stopped = false;
    const f = await sessions(
      (turn) => {
        write(turn, `P1 ${turn.session}.${turn.n}\n`);
        // First interruption: the implementer dies after writing, twice.
        if (turn.kind === "implement" && crashes < 2) {
          crashes += 1;
          return { exit: 1 };
        }
        // Second: the session instance goes away under the fix turn, whose
        // edits are no longer what the implementer left.
        if (turn.kind === "repair" && !stopped) {
          stopped = true;
          loop?.stop("now");
          return { hang: true };
        }
        return {};
      },
      { review: (_key, round) => (round === 0 ? [high()] : []) },
    );
    expect((await start(f, { until: "P1" })).outcome.done).toEqual([]);

    loop = await f.executor().start(f.s.ctx, f.s.repo, f.s.key, {
      resume: true,
      until: "P1",
    });
    expect((await loop.done).done).toEqual([]);
    expect(f.s.state("P1")?.state).toBe("active");
    expect(f.prompts(2).map((turn) => turn.kind)).toEqual(["repair"]);
    expect(fs.readFileSync(path.join(f.s.worktree, "a.txt"), "utf8")).toBe(
      "P1 2.1\n",
    );

    // The third run neither refuses the tree nor implements over it: the
    // review replays, and the fix turn runs again in a new session.
    const resumed = await start(f, { resume: true, until: "P1" });
    expect(resumed.outcome.reason).not.toContain("Edits changed");
    expect(resumed.outcome.done).toEqual(["P1"]);
    expect(f.sent.filter((turn) => turn.kind === "implement")).toHaveLength(2);
    expect(f.calls("code-review", "P1")).toHaveLength(2);
    expect(f.prompts(3).map((turn) => turn.kind)).toEqual(["repair"]);
    expect(f.prompts(3)[0].prompt).toContain("## Resuming this phase");
    expect(f.prompts(3)[0].prompt).toContain("- F1 (high, open) at a.txt:1");
    expect(
      events(f.attempt("P1")).filter((e) => e.type === "revalidated"),
    ).toHaveLength(1);
    expect(git(f.s.worktree, "show", `${f.s.state("P1")?.commit}:a.txt`)).toBe(
      "P1 3.1",
    );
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
    f.s.user.choose = answer(
      (_title, labels) =>
        labels.find((l) => l.startsWith("Fix it")) ?? labels[0],
    );
    f.s.user.words = vi.fn(async () => "The requirement names it") as never;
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
    expect(fix).toContain("## Sent back by the user");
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

  it("opens the session at the first findings turn, with the resume brief, when it revalidates an interrupted tree", async () => {
    let crashes = 0;
    const f = await sessions(
      (turn) => {
        write(turn, `P1 ${turn.session}.${turn.n}\n`);
        // The implementer dies after writing, on the retry too.
        if (turn.kind === "implement" && crashes < 2) {
          crashes += 1;
          return { exit: 1 };
        }
        return {};
      },
      { review: (_key, round) => (round === 0 ? [high()] : []) },
    );
    const interrupted = await start(f, { until: "P1" });
    expect(interrupted.outcome.done).toEqual([]);
    expect(f.s.state("P1")?.state).toBe("active");
    expect(f.rpc.children).toHaveLength(2);

    const resumed = await start(f, { resume: true, until: "P1" });
    expect(resumed.outcome.done).toEqual(["P1"]);
    expect(events(f.attempt("P1")).some((e) => e.type === "revalidated")).toBe(
      true,
    );
    // No implement turn runs over the tree: the third session opens with
    // the review's findings.
    expect(f.rpc.children).toHaveLength(3);
    expect(f.prompts(2).map((turn) => turn.kind)).toEqual(["repair"]);
    expect(f.prompts(2)[0].prompt).toContain("## Resuming this phase");
    expect(f.prompts(2)[0].prompt).toContain("## Yardstick");
    expect(f.prompts(2)[0].prompt).toContain("- F1 (high, open) at a.txt:1");
  });

  it("refuses a phase on a stage runner that opens no session", async () => {
    const { agent } = scripted();
    const s = await setup(agent);
    // A bare function: a runner of one-shot stages and nothing else.
    const plain: StageRunner = (request) => agent(request as never) as never;
    const executor = new LoopExecutor(s.pi, {
      ask: s.ask,
      agent: plain,
      preflight: async () => {},
    });
    const loop = await executor.start(s.ctx, s.repo, s.key);
    expect((await loop.done).reason).toContain(
      "The stage runner opens no agent session",
    );
  });
});
