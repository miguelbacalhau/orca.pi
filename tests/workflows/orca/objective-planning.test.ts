import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireOwnership,
  type ExecutionScope,
} from "../../../src/core/execution/api.ts";
import {
  type Finding,
  VERSION,
} from "../../../src/workflows/orca/contracts.ts";
import type {
  Phase,
  PlanDraft,
} from "../../../src/workflows/orca/objective.ts";
import { staleDesign } from "../../../src/workflows/orca/objective.ts";
import {
  approvalDocument,
  approvalSummary,
  type PlanningGate,
  planningRefusal,
  planningSummary,
  planObjective,
  planResidue,
} from "../../../src/workflows/orca/objective-planning.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  archiveObjective,
  executorLock,
  installPlan,
  journalEvents,
  loadPlan,
  loadRecords,
  loadReview,
  objectiveDir,
  proposalNumbers,
  saveDecision,
  saveProposal,
  stateOf,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import type {
  AgentRequest,
  StageRunner,
} from "../../../src/workflows/orca/stage-runner.ts";
import { exec } from "../../core/worktree/fixture.ts";
import { fixture } from "./fixture.ts";
import { draft, phase } from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const finding = (severity: Finding["severity"], id = "F1") => ({
  id,
  severity,
  location: "P1",
  rationale: `A ${severity} problem`,
  evidence: "a.txt:1",
});
/** A plan that leaves R2 unrealized: validation refuses it. */
const uncited = (): PlanDraft => draft([phase(1)]);

interface Script {
  /** What the planner answers, in turn; the last repeats. */
  plans: PlanDraft[];
  /** What the reviewer answers. */
  findings?: ReturnType<typeof finding>[];
}
function scripted(script: Script) {
  let planned = 0;
  const agent = vi.fn<StageRunner>(async (request: AgentRequest) => {
    if (request.stage === "planner")
      return structuredClone(
        script.plans[Math.min(planned++, script.plans.length - 1)],
      ) as never;
    if (request.stage === "plan-review")
      return { findings: script.findings ?? [] } as never;
    throw new Error(`Unexpected stage ${request.stage}`);
  });
  const calls = (stage: string) =>
    agent.mock.calls
      .map(([request]) => request)
      .filter((request) => request.stage === stage);
  return { agent, calls };
}

/** `agent` is a mocked `StageRunner`. */
async function setup(agent: unknown, approved = true) {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const objective = await createObjectiveWorktree(exec, f.repo, {
    idea: "Two files",
    base: "main",
    cwd: f.bare.main,
  });
  const key = objective.key;
  updateObjective(f.repo, key, {
    outcome: "Deliver two independent files",
    requirements: [
      { id: "R1", text: "Deliver a.txt" },
      { id: "R2", text: "Deliver b.txt" },
    ],
    constraints: [{ id: "C1", text: "Write nothing outside a.txt and b.txt" }],
  });
  saveDecision(f.repo, key, {
    question: "Which line ending?",
    state: "decided",
    source: "discussion",
    options: ["LF", "CRLF"],
    decision: "LF",
  });
  // The planner runs on the spec row, the review on the reconcile row.
  const config = path.join(f.repo.root, ".orca", "configs", "orca.json");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ "spec.model": "fake/other" }));
  const approve = vi.fn<PlanningGate["approve"]>(async () => approved);
  const gate: PlanningGate = {
    exec,
    ctx: f.ctx,
    repo: f.repo,
    agent: agent as StageRunner,
    scopes: new Set<ExecutionScope>(),
    approve,
  };
  const snapshots = () =>
    fs.readdirSync(f.repo.root).filter((name) => name.includes("snapshot"));
  return { ...f, objective, key, gate, approve, snapshots };
}

describe("planObjective", () => {
  it("reuses an unchanged review and records only explicit build approval", async () => {
    const { agent, calls } = scripted({ plans: [draft()], findings: [] });
    const s = await setup(agent);
    s.approve.mockResolvedValueOnce("later").mockResolvedValueOnce("build");
    expect((await planObjective(s.gate, s.key)).status).toBe("declined");
    expect(loadPlan(s.repo, s.key)).toBeUndefined();
    const built = await planObjective(s.gate, s.key);
    expect(calls("planner")).toHaveLength(1);
    expect(calls("plan-review")).toHaveLength(1);
    if (built.status !== "installed") throw new Error("Missing installation");
    expect(built.approval).toBeTruthy();
    expect(
      journalEvents(s.repo, s.key)
        .filter((e) => e.type === "build-approved")
        .map((e) => e.data),
    ).toEqual([expect.objectContaining({ identity: built.approval })]);
  });
  it("plans in a snapshot of the branch, reviews, and installs the approved plan", async () => {
    const { agent, calls } = scripted({
      plans: [draft()],
      findings: [finding("low")],
    });
    const s = await setup(agent);
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome).toMatchObject({
      status: "installed",
      proposal: 1,
      revision: { status: "none" },
      findings: [{ id: "F1", severity: "low", disposition: "open" }],
    });
    expect(loadPlan(s.repo, s.key)?.phases.map((p) => p.id)).toEqual([
      "P1",
      "P2",
    ]);
    expect(loadReview(s.repo, s.key, 1)?.findings).toHaveLength(1);
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("ready");

    const [planner] = calls("planner");
    expect(planner.options).toMatchObject({
      model: "fake/other",
      tools: ["read", "grep", "find", "ls"],
      noExtensions: true,
    });
    expect(path.basename(planner.options.cwd as string)).toMatch(
      /^orca\.\.plan-snapshot-/,
    );
    const asked = JSON.parse(planner.prompt);
    expect(asked).toMatchObject({
      installed: null,
      nextPhase: "P1",
      objective: { requirements: [{ id: "R1" }, { id: "R2" }] },
      decisions: [{ id: "D1", state: "decided" }],
    });
    expect(asked.declined).toBeUndefined();
    const [review] = calls("plan-review");
    expect(review.options).toMatchObject({ model: "fake/model" });
    expect(review.options.cwd).toBe(planner.options.cwd);
    expect(JSON.parse(review.prompt)).toMatchObject({
      instructions: expect.stringMatching(/^Plan review:/),
      proposal: { number: 1, plan: { phases: [{ id: "P1" }, { id: "P2" }] } },
    });
    // The snapshot is gone before the approval, which shows the proposal
    // and what is left of the review.
    expect(s.snapshots()).toEqual([]);
    expect(s.gate.scopes.size).toBe(0);
    const [title, document] = s.approve.mock.calls[0];
    expect(title).toBe("Plan for Two files");
    expect(document).toMatch(/^# Proposed plan 1\n/);
    expect(document).toContain("### P2: Create b");
    expect(document).toContain(
      "No critical or high findings. Remaining findings:\n\n- F1 (low) P1: A low problem",
    );
    expect(planningSummary(outcome)).toBe("Plan 1 installed · 2 phases");
    expect(
      fs.existsSync(path.join(objectiveDir(s.repo, s.key), "planning-owner")),
    ).toBe(false);
  });
  it("sends validation refusals back to the planner once", async () => {
    const { agent, calls } = scripted({ plans: [uncited(), draft()] });
    const s = await setup(agent);
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome.status).toBe("installed");
    const [, retry] = calls("planner").map((r) => JSON.parse(r.prompt));
    expect(retry.instructions).toMatch(/^Validation refused `previousPlan`/);
    expect(retry.refusals).toContain("[uncited]");
    expect(retry.previousPlan.phases).toHaveLength(1);
    // Only the plan that validated was saved.
    expect(proposalNumbers(s.repo, s.key)).toEqual([1]);
  });
  it("gives up after a second refusal, saving nothing and asking nothing", async () => {
    const { agent, calls } = scripted({ plans: [uncited()] });
    const s = await setup(agent);
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome.status).toBe("invalid");
    if (outcome.status !== "invalid") return;
    expect(outcome.refusals.map((r) => r.rule)).toContain("uncited");
    expect(calls("planner")).toHaveLength(2);
    expect(calls("plan-review")).toHaveLength(0);
    expect(s.approve).not.toHaveBeenCalled();
    expect(proposalNumbers(s.repo, s.key)).toEqual([]);
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("discussing");
    expect(planningSummary(outcome)).toMatch(
      /^No plan: validation refused it twice\n- \[uncited\]/,
    );
    expect(s.snapshots()).toEqual([]);
  });
  it("revises once for a high finding and shows the revision, not reviewed again", async () => {
    const revised = draft();
    revised.risks = ["F1 stands: P1 is small enough"];
    const { agent, calls } = scripted({
      plans: [draft(), revised],
      findings: [finding("high"), finding("medium", "F2")],
    });
    const s = await setup(agent);
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome).toMatchObject({
      status: "installed",
      proposal: 2,
      revision: { status: "revised", from: 1 },
    });
    expect(calls("plan-review")).toHaveLength(1);
    const revision = JSON.parse(calls("planner")[1].prompt);
    expect(revision.instructions).toMatch(/This revision is final/);
    expect(revision.review.map((f: Finding) => f.id)).toEqual(["F1", "F2"]);
    expect(revision.previousPlan.risks).toEqual([]);
    expect(loadPlan(s.repo, s.key)).toMatchObject({
      proposal: 2,
      risks: ["F1 stands: P1 is small enough"],
    });
    expect(loadReview(s.repo, s.key, 2)).toBeUndefined();
    const document = s.approve.mock.calls[0][1];
    expect(document).toMatch(/^# Proposed plan 2\n/);
    expect(document).toContain(
      "This is its one revision, which answers them (a rebuttal is a risk entry) and is final: it was not reviewed again.",
    );
    expect(document).toContain("- F2 (medium) P1: A medium problem");
  });
  it("shows the reviewed proposal when its revision never validates", async () => {
    const { agent, calls } = scripted({
      plans: [draft(), uncited()],
      findings: [finding("critical")],
    });
    const s = await setup(agent);
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome).toMatchObject({
      status: "installed",
      proposal: 1,
      revision: { status: "refused" },
    });
    expect(calls("planner")).toHaveLength(3);
    const retry = JSON.parse(calls("planner")[2].prompt);
    expect(retry.review.map((f: Finding) => f.id)).toEqual(["F1"]);
    expect(retry.instructions).toMatch(
      /^Validation refused[\s\S]*This revision is final/,
    );
    expect(proposalNumbers(s.repo, s.key)).toEqual([1]);
    expect(s.approve.mock.calls[0][1]).toContain(
      "their revision failed validation twice, so it was discarded",
    );
  });
  it("keeps a declined proposal and leaves the objective planning", async () => {
    const { agent, calls } = scripted({ plans: [draft()] });
    const s = await setup(agent, false);
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome).toMatchObject({ status: "declined", proposal: 1 });
    expect(loadPlan(s.repo, s.key)).toBeUndefined();
    const records = loadRecords(s.repo, s.key);
    expect(records.proposal).toBe(1);
    expect(stateOf(records)).toBe("planning");
    expect(planningSummary(outcome)).toBe(
      "Plan 1 declined · kept as a proposal; the objective is planning",
    );
    // Planning again shows the planner what was declined, and numbers on.
    s.approve.mockResolvedValue(true);
    expect(await planObjective(s.gate, s.key)).toMatchObject({
      status: "installed",
      proposal: 2,
    });
    expect(JSON.parse(calls("planner")[1].prompt)).toMatchObject({
      instructions: expect.stringContaining("`declined`"),
      declined: { number: 1 },
    });
  });
  it("replans from the installed plan, numbering on", async () => {
    const extended = draft([
      phase(1, {
        state: "done",
        commit: "c".repeat(40),
        executor: { kind: "loop" },
      }),
      phase(2),
      phase(3),
    ]);
    const { agent, calls } = scripted({ plans: [draft(), extended] });
    const s = await setup(agent);
    await planObjective(s.gate, s.key);
    updatePhase(s.repo, s.key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    await expect(planObjective(s.gate, s.key)).rejects.toThrow(
      "P1 is active: an executor is running it, or was interrupted.",
    );
    updatePhase(s.repo, s.key, "P1", { state: "done", commit: "c".repeat(40) });
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome).toMatchObject({ status: "installed", proposal: 2 });
    const asked = JSON.parse(calls("planner")[1].prompt);
    expect(asked.nextPhase).toBe("P3");
    expect(asked.installed.phases[0]).toMatchObject({
      id: "P1",
      state: "done",
    });
    expect(loadPlan(s.repo, s.key)?.phases.map((p) => p.id)).toEqual([
      "P1",
      "P2",
      "P3",
    ]);
  });
  it("shows the planner no ruling on a failed final acceptance, and the decision a discussed one ended in", async () => {
    const { agent, calls } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    const source = "final acceptance after P2";
    saveDecision(s.repo, s.key, {
      question: "Final acceptance after P2 failed: conflict: G1 vs D1",
      state: "decided",
      source,
      options: [],
      decision: "Fix it: add a fix phase and run it",
      why: "Ruled by the user at final acceptance",
    });
    saveDecision(s.repo, s.key, {
      question: "Final acceptance after P2 failed. How should it go on?",
      state: "decided",
      source,
      options: [],
      decision: "Follow D1",
      why: "Simpler",
    });
    await planObjective(s.gate, s.key);
    for (const stage of ["planner", "plan-review"])
      expect(
        JSON.parse(calls(stage)[0].prompt).decisions.map(
          (d: { id: string }) => d.id,
        ),
      ).toEqual(["D1", "D3"]);
  });
  it("refuses an open decision, no requirements, an archive, a pass already running or a running executor", async () => {
    const { agent } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    saveDecision(s.repo, s.key, {
      question: "Cap the delay?",
      state: "open",
      source: "discussion",
      options: [],
    });
    await expect(planObjective(s.gate, s.key)).rejects.toThrow(
      "Decision D2 is open: decide or defer it before planning",
    );
    saveDecision(s.repo, s.key, {
      id: "D2",
      question: "Cap the delay?",
      state: "deferred",
      source: "discussion",
      options: [],
    });
    const owner = acquireOwnership(
      path.join(objectiveDir(s.repo, s.key), "planning-owner"),
    );
    try {
      await expect(planObjective(s.gate, s.key)).rejects.toThrow(
        "A planning pass for this objective is already running",
      );
    } finally {
      owner.release();
    }
    // An executor holds the objective (a loop's final acceptance, a run's
    // drain) with no phase active: planning waits for it all the same.
    const executor = acquireOwnership(executorLock(s.repo, s.key));
    try {
      await expect(planObjective(s.gate, s.key)).rejects.toThrow(
        "A build is running for this objective",
      );
    } finally {
      executor.release();
    }
    const { outcome } = loadRecords(s.repo, s.key).objective;
    updateObjective(s.repo, s.key, { outcome: "" });
    await expect(planObjective(s.gate, s.key)).rejects.toThrow(
      "The objective has no outcome yet: write it before planning",
    );
    updateObjective(s.repo, s.key, { outcome });
    updateObjective(s.repo, s.key, { requirements: [] });
    await expect(planObjective(s.gate, s.key)).rejects.toThrow(
      "no requirements yet",
    );
    archiveObjective(s.repo, s.key, {
      outcome: "set-aside",
      at: new Date().toISOString(),
    });
    await expect(planObjective(s.gate, s.key)).rejects.toThrow("is archived");
    expect(agent).not.toHaveBeenCalled();
    expect(s.approve).not.toHaveBeenCalled();
  });
});

describe("planningRefusal", () => {
  it("lets an open decision a blocked phase waits on through", async () => {
    const { agent } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    saveProposal(s.repo, s.key, draft());
    installPlan(s.repo, s.key, 1);
    updatePhase(s.repo, s.key, "P2", {
      state: "active",
      executor: { kind: "loop" },
    });
    saveDecision(s.repo, s.key, {
      question: "Which encoding?",
      state: "open",
      source: "P2 (dispute)",
      options: [],
    });
    updatePhase(s.repo, s.key, "P2", { state: "blocked", blockedOn: "D2" });
    expect(planningRefusal(loadRecords(s.repo, s.key))).toBeUndefined();
  });
});

describe("planResidue", () => {
  it("counts a loop's attempted phase while the worktree is dirty", async () => {
    const { agent } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    const attempted = (n: number, executor: Phase["executor"]): Phase =>
      phase(n, { executor });
    const plan = {
      ...draft([
        attempted(1, { kind: "loop" }),
        attempted(2, { kind: "loop" }),
        phase(3),
      ]),
      version: VERSION as typeof VERSION,
      proposal: 1,
      installedAt: "now",
      sequence: 3,
      designDigests: { P1: {}, P2: {}, P3: {} },
    };
    expect(
      [...(await planResidue(exec, s.repo, s.objective, plan))].sort(),
    ).toEqual([]);
    fs.writeFileSync(path.join(s.objective.worktree, "a.txt"), "a\n");
    expect(
      [...(await planResidue(exec, s.repo, s.objective, plan))].sort(),
    ).toEqual(["P1", "P2"]);
  });
});

describe("approvalDocument", () => {
  it("says when the review found nothing", () => {
    const document = approvalDocument({ number: 3, plan: draft() }, [], {
      status: "none",
    });
    expect(document).toMatch(
      /^# Proposed plan 3\n[\s\S]*## Review\n\nThe review found nothing\.\n$/,
    );
    expect(document).not.toContain("In the spec, in no phase");
  });
  it("lists the design points no phase cites, before the review", () => {
    const document = approvalDocument(
      { number: 3, plan: draft() },
      [],
      { status: "none" },
      [
        { id: "G2", title: "Endings", text: "LF" },
        { id: "G5", title: "Mode", text: "0644" },
      ],
    );
    expect(document).toContain(
      "## In the spec, in no phase\n\nNo phase cites these design points, so no phase is held to them. Approve if they need no work; otherwise decline and say what is missing.\n\n- G2: Endings\n- G5: Mode\n\n## Review\n\nThe review found nothing.",
    );
  });
  it("keeps the uncited design points in the collapsed summary", () => {
    const uncited = [
      { id: "G2", title: "Endings", text: "LF" },
      { id: "G5", title: "Mode", text: "0644" },
    ];
    const plan = draft();
    const summary = approvalSummary(
      approvalDocument({ number: 3, plan }, [], { status: "none" }, uncited),
    );
    expect(summary).toMatch(/^# Proposed plan 3\n/);
    expect(summary).toMatch(
      /\n## In the spec, in no phase\n- G2: Endings\n- G5: Mode$/,
    );
    // Its phases, and no other section's heading or bullets.
    expect(
      summary.split("\n").filter((l) => l.startsWith("### ")),
    ).toHaveLength(plan.phases.length);
    expect(summary.split("\n").filter((l) => l.startsWith("- "))).toEqual([
      "- G2: Endings",
      "- G5: Mode",
    ]);
    expect(
      approvalSummary(
        approvalDocument({ number: 3, plan }, [], { status: "none" }),
      ),
    ).not.toContain("In the spec");
  });
  it("installs nothing when the design is edited while the approved tip is resolved", async () => {
    const { agent } = scripted({
      plans: [draft([phase(1, { design: ["G1"] }), phase(2)])],
    });
    const s = await setup(agent);
    const point = (text: string) => ({
      design: [{ id: "G1", title: "Own name", text }],
    });
    updateObjective(s.repo, s.key, point("Each file names itself"));
    let approved = false;
    s.approve.mockImplementation(async () => {
      approved = true;
      return "save";
    });
    const gate: PlanningGate = {
      ...s.gate,
      exec: {
        exec: (...args) => {
          if (approved) {
            approved = false;
            updateObjective(s.repo, s.key, point("Each file names its path"));
          }
          return s.gate.exec.exec(...args);
        },
      },
    };
    await expect(planObjective(gate, s.key)).rejects.toThrow(
      "The tip or objective changed during approval",
    );
    expect(loadPlan(s.repo, s.key)).toBeUndefined();
  });
  it.each([
    ["drafted", 0],
    ["reviewed", 1],
  ])(
    "works no further on a plan the objective outran while it was %s, and keeps it for the next pass",
    async (when, reviews) => {
      const { agent, calls } = scripted({
        plans: [draft()],
        findings: [finding("high")],
      });
      const s = await setup(agent);
      const answers = agent.getMockImplementation() as StageRunner;
      agent.mockImplementation(async (request) => {
        if (request.stage === (reviews ? "plan-review" : "planner"))
          updateObjective(s.repo, s.key, { outcome: `Changed: ${when}` });
        return answers(request);
      });
      expect(await planObjective(s.gate, s.key)).toEqual({
        status: "outdated",
        proposal: 1,
      });
      expect(calls("planner")).toHaveLength(1);
      expect(calls("plan-review")).toHaveLength(reviews);
      expect(s.approve).not.toHaveBeenCalled();
      expect(proposalNumbers(s.repo, s.key)).toEqual([1]);
      expect(
        journalEvents(s.repo, s.key).findLast(
          (e) => e.type === "planning-ended",
        )?.data,
      ).toEqual({ status: "outdated" });
      agent.mockImplementation(answers);
      expect((await planObjective(s.gate, s.key)).status).toBe("installed");
      expect(calls("planner")[1].prompt).toContain('"declined":{"number":1');
    },
  );
  it("asks for no second revision of a plan the objective outran", async () => {
    const { agent, calls } = scripted({
      plans: [draft(), uncited()],
      findings: [finding("high")],
    });
    const s = await setup(agent);
    const answers = agent.getMockImplementation() as StageRunner;
    agent.mockImplementation(async (request) => {
      if (calls("planner").length === 2)
        updateObjective(s.repo, s.key, { outcome: "Changed" });
      return answers(request);
    });
    expect(await planObjective(s.gate, s.key)).toEqual({
      status: "outdated",
      proposal: 1,
    });
    expect(calls("planner")).toHaveLength(2);
    expect(s.approve).not.toHaveBeenCalled();
    // Nor does its one refusal pass for the two that settle a review.
    expect(journalEvents(s.repo, s.key).map((e) => e.type)).not.toContain(
      "proposal-reviewed",
    );
  });
  it("installs nothing once it is stopped while the approved tip is resolved", async () => {
    const { agent } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    const stop = new AbortController();
    let approved = false;
    s.approve.mockImplementation(async () => {
      approved = true;
      return "save";
    });
    const gate: PlanningGate = {
      ...s.gate,
      signal: stop.signal,
      exec: {
        exec: (...args) => {
          if (approved) stop.abort(new Error("Planning was stopped"));
          return s.gate.exec.exec(...args);
        },
      },
    };
    await expect(planObjective(gate, s.key)).rejects.toThrow(
      "Planning was stopped",
    );
    expect(loadPlan(s.repo, s.key)).toBeUndefined();
  });
  it("installs nothing under an executor that started while it waited for the records", async () => {
    const { agent } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    const directory = objectiveDir(s.repo, s.key);
    const ready = path.join(s.repo.root, "ready");
    // Another session writes the records as the plan is approved, and its
    // loop has started by the time it lets them go.
    let child: ChildProcess | undefined;
    try {
      s.approve.mockImplementation(async () => {
        child = spawn(
          "bun",
          [
            "-e",
            `import * as fs from "node:fs";
        import { acquireOwnership } from ${JSON.stringify(path.resolve("src/core/execution/api.ts"))};
        const records = acquireOwnership(${JSON.stringify(path.join(directory, "records"))});
        fs.writeFileSync(${JSON.stringify(ready)}, "");
        await new Promise((resolve) => setTimeout(resolve, 400));
        acquireOwnership(${JSON.stringify(executorLock(s.repo, s.key))});
        records.release();
        setTimeout(() => {}, 30000);`,
          ],
          { stdio: "ignore" },
        );
        await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), {
          timeout: 10000,
          interval: 5,
        });
        return "save";
      });
      await expect(planObjective(s.gate, s.key)).rejects.toThrow(
        "A build started during approval",
      );
    } finally {
      child?.kill("SIGKILL");
    }
    expect(loadPlan(s.repo, s.key)).toBeUndefined();
  }, 20000);
  it("tells the planner which pending phases were planned for a design that changed, and replanning clears it", async () => {
    const bound = draft([phase(1, { design: ["G1"] }), phase(2)]);
    const { agent, calls } = scripted({ plans: [bound, bound] });
    const s = await setup(agent);
    const point = (text: string) => ({
      design: [{ id: "G1", title: "Own name", text }],
    });
    updateObjective(s.repo, s.key, point("Each file names itself"));
    await planObjective(s.gate, s.key);
    const first = JSON.parse(calls("planner")[0].prompt);
    expect(first.changedDesign).toBeUndefined();
    updateObjective(s.repo, s.key, point("Each file names its path"));
    const stale = () => {
      const records = loadRecords(s.repo, s.key);
      if (!records.plan) throw new Error("No plan");
      return staleDesign(records.plan, records.objective.design);
    };
    expect(stale().map((x) => x.phase)).toEqual(["P1"]);
    expect((await planObjective(s.gate, s.key)).status).toBe("installed");
    for (const stage of ["planner", "plan-review"]) {
      const asked = JSON.parse(calls(stage).at(-1)?.prompt ?? "");
      expect(asked.changedDesign).toEqual(["G1 changed under P1"]);
      // The digests are the store's, not the planner's to copy.
      expect(asked.installed.designDigests).toBeUndefined();
      expect(asked.installed.phases).toHaveLength(2);
    }
    // The same phase, planned again for the point as it reads now.
    expect(stale()).toEqual([]);
  });
  it("shows the user the design points a validated plan leaves uncited, and installs it all the same", async () => {
    const bound = draft([phase(1, { design: ["G1"] }), phase(2)]);
    const { agent, calls } = scripted({ plans: [bound] });
    const s = await setup(agent);
    updateObjective(s.repo, s.key, {
      design: [
        { id: "G1", title: "Own name", text: "Each file names itself" },
        { id: "G2", title: "Endings", text: "LF, never CRLF" },
      ],
    });
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome.status).toBe("installed");
    // The planner and the reviewer both read the design.
    for (const stage of ["planner", "plan-review"])
      expect(JSON.parse(calls(stage)[0].prompt).objective.design).toEqual([
        { id: "G1", title: "Own name", text: "Each file names itself" },
        { id: "G2", title: "Endings", text: "LF, never CRLF" },
      ]);
    const document = s.approve.mock.calls[0][1];
    expect(document).toContain("Realizes: R1, G1");
    expect(document).toContain(
      "## In the spec, in no phase\n\nNo phase cites these design points",
    );
    expect(document).toContain("- G2: Endings");
    expect(document).not.toContain("- G1: Own name");
    expect(loadPlan(s.repo, s.key)?.phases[0].design).toEqual(["G1"]);
  });
  it("refuses a plan that cites a design point the objective lacks", async () => {
    const unknown = draft([phase(1, { design: ["G9"] }), phase(2)]);
    const { agent } = scripted({ plans: [unknown, unknown] });
    const s = await setup(agent);
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome.status).toBe("invalid");
    expect(planningSummary(outcome)).toContain(
      "[unknown-reference] P1 cites unknown design point G9",
    );
    expect(s.approve).not.toHaveBeenCalled();
  });
});
