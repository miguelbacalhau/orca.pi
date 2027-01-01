import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Check } from "typebox/value";
import { afterEach, describe, expect, vi } from "vitest";
import {
  acquireOwnership,
  type ExecutionScope,
} from "../../../src/core/execution/api.ts";
import {
  type ChecksRead,
  checksFile,
  projectCommands,
  type RepoCheck,
  readChecks,
} from "../../../src/workflows/orca/checks.ts";
import {
  type Finding,
  VERSION,
} from "../../../src/workflows/orca/contracts.ts";
import { untilRefusal } from "../../../src/workflows/orca/loop.ts";
import type {
  Phase,
  PlanDraft,
} from "../../../src/workflows/orca/objective.ts";
import {
  retiredOf,
  staleDesign,
} from "../../../src/workflows/orca/objective.ts";
import {
  approvalDocument,
  approvalSummary,
  checksSince,
  editsSay,
  installApproved,
  type PlanningGate,
  planFirst,
  planningRefusal,
  planningSummary,
  planObjective,
  planResidue,
  planReviewed,
  presentedPlan,
  StillWaits,
  waitingPlan,
  wantChanged,
} from "../../../src/workflows/orca/objective-planning.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  approveAhead,
  archiveObjective,
  endSpike,
  executorLock,
  installPlan,
  journal,
  journalEvents,
  judgeSpike,
  keepForPlan,
  loadPlan,
  loadRecords,
  loadReview,
  type Order,
  objectiveDir,
  orderVoided,
  planningLock,
  proposalNumbers,
  saveDecision,
  saveProposal,
  startSpike,
  stateOf,
  updateObjective,
  updatePhase,
  withdrawAhead,
} from "../../../src/workflows/orca/objective-store.ts";
import * as planValidation from "../../../src/workflows/orca/plan-validation.ts";
import { objectivePresents } from "../../../src/workflows/orca/presents.ts";
import type {
  AgentRequest,
  StageRunner,
} from "../../../src/workflows/orca/stage-runner.ts";
import { digest } from "../../../src/workflows/orca/store.ts";
import { exec, git } from "../../core/worktree/fixture.ts";
import { it } from "../../shard.ts";
import { fixture } from "./fixture.ts";
import {
  approvePlan,
  decision,
  draft,
  ordering,
  phase,
  planApproved,
  SHA,
} from "./objective-fixture.ts";

vi.mock("../../../src/workflows/orca/checks.ts", async (original) => {
  const actual = await original<{ readChecks: (root: string) => unknown }>();
  return { ...actual, readChecks: vi.fn(actual.readChecks) };
});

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
    if (request.stage === "planner") {
      const plan = script.plans[Math.min(planned++, script.plans.length - 1)];
      const { review = [] } = JSON.parse(request.prompt) as {
        review?: Finding[];
      };
      const answers = review.map(({ id }) => ({
        finding: id,
        changed: false,
        answer: "It stands.",
      }));
      const answer = { ...(review.length ? { answers } : {}), ...plan };
      // Another never gets as far as the planning.
      if (!Check(request.schema, answer))
        throw new Error("No answer the planner could give");
      return structuredClone(answer) as never;
    }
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
async function setup(agent: unknown) {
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
  const gate: PlanningGate = {
    exec,
    ctx: f.ctx,
    repo: f.repo,
    agent: agent as StageRunner,
    scopes: new Set<ExecutionScope>(),
  };
  /** The plan that waits as the chat shows it. */
  const shown = () => {
    const waits = waitingPlan(f.repo, key);
    return waits && presentedPlan(f.repo, key, waits);
  };
  const snapshots = () =>
    fs.readdirSync(f.repo.root).filter((name) => name.includes("snapshot"));
  return { ...f, objective, key, gate, shown, snapshots };
}
type Setup = Awaited<ReturnType<typeof setup>>;
/** What the last review came to, as the journal has it. */
const lastReview = ({ repo, key }: Setup) =>
  journalEvents(repo, key).findLast(({ type }) => type === "proposal-reviewed")
    ?.data;

/** That a phase ends what P1 is accepted by. */
const [ranA1] = phase(1).acceptance;
const endsA1 = {
  check: "A1",
  why: "a.txt goes",
  ran: [ranA1.command, ...ranA1.args],
};
describe("planObjective", () => {
  it("shows an unchanged plan again without another review, as the same question, and grants a build to one answer only", async () => {
    const { agent, calls } = scripted({ plans: [draft()], findings: [] });
    const s = await setup(agent);
    expect(await planObjective(s.gate, s.key)).toMatchObject({
      status: "presented",
      proposal: 1,
    });
    // The pass is over, and only the records say that the plan waits.
    expect(fs.existsSync(planningLock(s.repo, s.key))).toBe(false);
    const waits = waitingPlan(s.repo, s.key);
    expect(waits?.asks).toEqual({
      id: waits?.question,
      title: "Build plan 1?",
    });
    expect(loadPlan(s.repo, s.key)).toBeUndefined();
    // That takes no pass: it may be answered all the while.
    const begun = vi.fn();
    await planObjective({ ...s.gate, begun }, s.key);
    expect(begun).not.toHaveBeenCalled();
    expect(calls("planner")).toHaveLength(1);
    expect(calls("plan-review")).toHaveLength(1);
    expect(waitingPlan(s.repo, s.key)).toEqual(waits);

    const built = await approvePlan(s.gate, s.key, "looks good, go on");
    if (built.status !== "installed") throw new Error("Missing installation");
    expect(built.approval).toBeTruthy();
    const events = journalEvents(s.repo, s.key);
    expect(
      events.filter((e) => e.type === "build-approved").map((e) => e.data),
    ).toEqual([expect.objectContaining({ identity: built.approval })]);
    // The approval is on record, in their words, before what it did.
    const types = events.map((e) => e.type);
    expect(types.slice(types.indexOf("plan-answered"))).toEqual([
      "plan-answered",
      "plan-installed",
      "build-approved",
    ]);
    expect(events.find((e) => e.type === "plan-answered")?.data).toEqual({
      question: waits?.question,
      words: "looks good, go on",
      message: expect.any(String),
      at: expect.any(Number),
    });
    expect(waitingPlan(s.repo, s.key)).toBeUndefined();
    await expect(
      installApproved(
        exec,
        s.repo,
        s.key,
        waits?.question ?? "",
        ordering(s.repo, s.key),
      ),
    ).rejects.toThrow("does not wait for an approval any more");
  });
  it("approves nothing for another question than the one that waits", async () => {
    const { agent } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    await planObjective(s.gate, s.key);
    const first = waitingPlan(s.repo, s.key)?.question ?? "";
    // The user wants it changed: another plan waits, as another question.
    wantChanged(s.repo, s.key, "One phase");
    await planObjective(s.gate, s.key);
    const second = waitingPlan(s.repo, s.key)?.question;
    expect(second).not.toBe(first);
    await expect(
      installApproved(exec, s.repo, s.key, first, ordering(s.repo, s.key)),
    ).rejects.toThrow("does not wait for an approval any more");
    const events = journalEvents(s.repo, s.key).map((e) => e.type);
    expect(events).not.toContain("plan-answered");
    expect(loadPlan(s.repo, s.key)).toBeUndefined();
    expect(waitingPlan(s.repo, s.key)?.question).toBe(second);
  });
  it.each([
    [
      "the objective",
      (s: Setup) => updateObjective(s.repo, s.key, { outcome: "Other files" }),
    ],
    [
      "a decision",
      (s: Setup) =>
        saveDecision(s.repo, s.key, {
          question: "Trailing newline?",
          state: "decided",
          source: "discussion",
          options: [],
          decision: "Always",
        }),
    ],
    [
      "the tip",
      (s: Setup) =>
        git(
          s.objective.worktree,
          ...["-c", "user.name=T", "-c", "user.email=t@example.com"],
          ...["commit", "--allow-empty", "-m", "Mine"],
        ),
    ],
    [
      "the proposal itself",
      (s: Setup) => {
        const file = path.join(
          objectiveDir(s.repo, s.key),
          "plan",
          "proposed-1.json",
        );
        const proposal = JSON.parse(fs.readFileSync(file, "utf8"));
        proposal.plan.risks = ["Slipped in"];
        fs.writeFileSync(file, JSON.stringify(proposal));
      },
    ],
  ])(
    "records an answer and installs nothing once %s changed",
    async (_what, change) => {
      const { agent } = scripted({ plans: [draft()] });
      const s = await setup(agent);
      await planObjective(s.gate, s.key);
      change(s);
      expect(waitingPlan(s.repo, s.key)).toBeDefined();
      expect(await approvePlan(s.gate, s.key)).toEqual({
        status: "outdated",
      });
      expect(loadPlan(s.repo, s.key)).toBeUndefined();
      expect(
        journalEvents(s.repo, s.key)
          .slice(-2)
          .map(({ type }) => type),
      ).toEqual(["plan-answered", "plan-outdated"]);
      expect(waitingPlan(s.repo, s.key)).toBeUndefined();
    },
  );
  describe("once the repository's checks changed", () => {
    const check = (id: string, run = "make old") => ({
      ...{ id, run, timeout: 60, gate: "phase" as const },
    });
    const put = (s: Setup, checks: object[], derivedAt = "then") =>
      fs.writeFileSync(
        checksFile(s.repo.root),
        JSON.stringify({ provenance: { derivedAt, sources: {} }, checks }),
      );
    /** A plan that ends `old`, waiting since there were `old` and `lint`, and `more`. */
    const waiting = async (...more: object[]) => {
      const retires = [{ check: "old", why: "It goes", ran: ["make old"] }];
      const plan = draft([phase(1, { retires }), phase(2)]);
      const { agent, calls } = scripted({ plans: [plan], findings: [] });
      const s = await setup(agent);
      put(s, [check("old"), check("lint", "lint"), ...more]);
      await planObjective(s.gate, s.key);
      const begun = vi.fn();
      const again = () => planObjective({ ...s.gate, begun }, s.key);
      return { s, calls, begun, again };
    };
    /** Rewrites the event of the plan that waits. */
    const rewrite = (s: Setup, change: (data: object) => object) => {
      const file = path.join(objectiveDir(s.repo, s.key), "journal.jsonl");
      const lines = fs.readFileSync(file, "utf8").trim().split("\n");
      const changed = lines.map((line) => {
        const event = JSON.parse(line);
        if (event.type === "plan-presented") event.data = change(event.data);
        return JSON.stringify(event);
      });
      fs.writeFileSync(file, `${changed.join("\n")}\n`);
    };

    it("takes a new date for no change", async () => {
      const { s, begun, again } = await waiting();
      put(s, [check("old"), check("lint", "lint")], "now");
      expect(await again()).toEqual({ status: "presented", proposal: 1 });
      expect(begun).not.toHaveBeenCalled();
      const built = await approvePlan(s.gate, s.key);
      expect(built.status).toBe("installed");
      expect(built).not.toHaveProperty("changed");
    });
    it("tells of another order only where the plan runs any in another for it", async () => {
      const [old, lint] = [check("old"), check("lint", "lint")];
      const types = check("types", "types");
      const last = (one: object) => ({ ...one, gate: "final" });
      const say = async (more: object[], ...checks: object[]) => {
        const { s } = await waiting(...more);
        put(s, checks);
        const built = await approvePlan(s.gate, s.key);
        if (built.status !== "installed") throw new Error("Nothing installed");
        return built.changed && editsSay(built.changed);
      };
      const order = "they run in another order";
      expect(await say([types], old, types, lint)).toBe(order);
      const [e2e, demo] = [
        last(check("e2e", "e2e")),
        last(check("demo", "demo")),
      ];
      expect(await say([e2e, demo], old, lint, demo, e2e)).toBe(order);
      // Its first phase ends `old`, so none of them runs it.
      expect(await say([], lint, old)).toBeUndefined();
      // One that runs at the end runs after the others wherever it is listed.
      expect(await say([e2e], e2e, old, lint)).toBeUndefined();
    });
    it("goes by the phase that is built next, and by what a shared run leaves", () => {
      const since = (made: object[], now: object[], over: object[]) =>
        checksSince(
          made as RepoCheck[],
          {
            state: "valid",
            file: { provenance: {}, checks: now },
          } as unknown as ChecksRead,
          { ...draft(over as Phase[]) },
        );
      const [make, use] = [check("make", "make it"), check("use", "use it")];
      const retires = [
        { check: "make", why: "It goes", ran: ["bash", "-c", "make it"] },
      ];
      const [blocked, free] = [
        phase(1, { state: "blocked", retires }),
        phase(2),
      ];
      const order = { reordered: true };
      // P1 waits for a decision, and P2 runs both.
      expect(since([make, use], [use, make], [blocked, free])).toMatchObject(
        order,
      );
      expect(
        since(
          [make, use],
          [use, make],
          [phase(1, { state: "blocked" }), phase(2, { retires })],
        ),
      ).toBeUndefined();
      // The one that runs at the end too is not run again there.
      const at = (id: string, run: string) => ({
        ...check(id, run),
        gate: "final",
      });
      const [style, types] = [at("style", "make lint"), at("types", "types")];
      const lint = check("lint", "make lint");
      expect(
        since([lint, style, types], [lint, types, style], [free]),
      ).toBeUndefined();
      expect(since([style, types], [types, style], [free])).toMatchObject(
        order,
      );
      // Under which id the shared run goes may hide that it moved, or look so.
      const [gen, prep] = [at("gen", "make gen"), at("prep", "make gen")];
      expect(
        since([gen, types, prep], [types, prep, gen], [free]),
      ).toMatchObject(order);
      expect(
        since([gen, prep, types], [prep, gen, types], [free]),
      ).toBeUndefined();
    });
    it("builds a plan that still fits them, and says which changed", async () => {
      const { s, begun, again } = await waiting();
      put(s, [check("new", "new"), check("old")]);
      expect(await again()).toEqual({ status: "presented", proposal: 1 });
      expect(begun).not.toHaveBeenCalled();
      const built = await approvePlan(s.gate, s.key);
      if (built.status !== "installed" || !built.changed)
        throw new Error("Missing what changed");
      expect(editsSay(built.changed)).toBe("lint is gone, new is new");
      // The build is approved with the ones there are.
      const { objective, decisions, plan } = loadRecords(s.repo, s.key);
      const tip = git(s.repo.root, "rev-parse", objective.branch);
      const checks = readChecks(s.repo.root);
      expect(built.approval).toBe(
        digest({ tip, plan, objective, decisions, checks }),
      );
    });
    it("retires a plan that does not fit them any more, and makes another", async () => {
      const { s, calls, again } = await waiting();
      put(s, [check("old", "false"), check("lint", "lint")]);
      const answer = await approvePlan(s.gate, s.key);
      if (answer.status !== "outdated" || !answer.changed)
        throw new Error("Missing what changed");
      expect(editsSay(answer.changed)).toBe("old changed");
      expect(loadPlan(s.repo, s.key)).toBeUndefined();
      expect(waitingPlan(s.repo, s.key)).toBeUndefined();
      // Its review was of the checks it was made with: it is not shown by that.
      expect((await again()).status).toBe("invalid");
      expect(calls("planner").length).toBeGreaterThan(1);
    });
    it("ends the check that is there, also when it is only written otherwise by now", async () => {
      const { s } = await waiting();
      const lint = check("lint", "lint");
      put(s, [check("old", "make  old"), lint]);
      const there = readChecks(s.repo.root);
      // Written once more right after it was read: that is the next build's.
      const read = vi.mocked(readChecks);
      const actual = read.getMockImplementation() as typeof readChecks;
      read.mockReturnValueOnce(there);
      read.mockImplementation(() => ({ state: "absent" }));
      cleanups.push(() => read.mockImplementation(actual));
      const built = await approvePlan(s.gate, s.key);
      if (built.status !== "installed") throw new Error("Missing installation");
      const done = built.plan.phases.map((p) => ({
        ...p,
        state: "done" as const,
      }));
      expect(retiredOf(projectCommands(there), { phases: done })).toEqual([
        "old",
      ]);
    });
    it("puts nothing on them that is not theirs", async () => {
      const { s } = await waiting();
      put(s, [check("old", "false"), check("lint", "lint")]);
      // Refused whatever the checks are.
      const refused = { ok: false, refusals: [] } as never;
      const validate = vi.spyOn(planValidation, "validatePlan");
      validate.mockReturnValueOnce(refused).mockReturnValueOnce(refused);
      cleanups.push(() => validate.mockRestore());
      expect(await approvePlan(s.gate, s.key)).toEqual({ status: "outdated" });
    });
    it("keeps a plan waiting, and records nothing, while no build could begin with them", async () => {
      const { s } = await waiting();
      const before = journalEvents(s.repo, s.key).length;
      const final = { ...check("old"), gate: "final" };
      for (const spoil of [
        () => fs.writeFileSync(checksFile(s.repo.root), "{"),
        () => fs.rmSync(checksFile(s.repo.root)),
        () => put(s, [final]),
      ]) {
        spoil();
        await expect(approvePlan(s.gate, s.key)).rejects.toThrow(
          "plan 1 still waits: no check that runs after each phase can be read",
        );
      }
      expect(journalEvents(s.repo, s.key)).toHaveLength(before);
      put(s, [check("old"), check("lint", "lint")]);
      expect((await approvePlan(s.gate, s.key)).status).toBe("installed");
    });
    it("uses up no approval with a list that is there and empty", async () => {
      const { agent } = scripted({ plans: [draft()], findings: [] });
      const s = await setup(agent);
      await planObjective(s.gate, s.key);
      put(s, []);
      await expect(approvePlan(s.gate, s.key)).rejects.toThrow(
        "plan 1 still waits",
      );
      expect(waitingPlan(s.repo, s.key)?.interrupted).toBe(false);
    });
    it("shows no plan that stopped fitting them while it was made, and one that fits", async () => {
      for (const [list, status] of [
        [[check("old")], "presented"],
        [[check("lint")], "outdated"],
      ] as const) {
        const { s } = await waiting();
        wantChanged(s.repo, s.key, "Again");
        const answer = s.gate.agent;
        const agent: StageRunner = async (request) => {
          if (request.stage === "plan-review") put(s, [...list]);
          return answer(request);
        };
        expect(await planObjective({ ...s.gate, agent }, s.key)).toEqual({
          ...{ status, proposal: 2 },
        });
      }
    });
    it("still has a plan from before the update answered while nothing changed", async () => {
      for (const [derivedAt, status] of [
        ["then", "installed"],
        ["now", "outdated"],
      ]) {
        const { s } = await waiting();
        const { objective, decisions, plan } = loadRecords(s.repo, s.key);
        rewrite(s, ({ checks: _, ...data }: { checks?: unknown }) => ({
          ...data,
          identity: digest({
            commit: git(s.repo.root, "rev-parse", objective.branch),
            ...{ objective, decisions, previous: plan },
            checks: readChecks(s.repo.root),
          }),
        }));
        put(s, [check("old"), check("lint", "lint")], derivedAt);
        expect((await approvePlan(s.gate, s.key)).status).toBe(status);
      }
    });
  });
  it("plans anew with feedback, and never shows the same plan by its old review", async () => {
    const { agent, calls } = scripted({ plans: [draft()], findings: [] });
    const s = await setup(agent);
    await planObjective(s.gate, s.key);
    const before = waitingPlan(s.repo, s.key);
    // Failed on the way, it is still what the next pass works with.
    const answers = agent.getMockImplementation() as StageRunner;
    agent.mockRejectedValueOnce(new Error("No credit"));
    const feedback = "One phase is enough";
    wantChanged(s.repo, s.key, feedback);
    await expect(planObjective(s.gate, s.key)).rejects.toThrow("No credit");
    expect(waitingPlan(s.repo, s.key)).toBeUndefined();
    agent.mockImplementation(answers);
    expect(await planObjective(s.gate, s.key)).toMatchObject({
      status: "presented",
      proposal: 2,
    });
    const asked = JSON.parse(calls("planner").at(-1)?.prompt ?? "");
    expect(asked.instructions).toContain(JSON.stringify(feedback));
    expect(asked.declined.number).toBe(1);
    expect(calls("plan-review")).toHaveLength(2);
    expect(waitingPlan(s.repo, s.key)?.question).not.toBe(before?.question);
  });
  it("does not show a plan again that was answered while it was looked at", async () => {
    const { agent, calls } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    await planObjective(s.gate, s.key);
    let answered = false;
    const answering: PlanningGate["exec"] = {
      exec: async (...args) => {
        if (!answered) {
          answered = true;
          await approvePlan(s.gate, s.key);
        }
        return exec.exec(...args);
      },
    };
    expect(await planObjective({ ...s.gate, exec: answering }, s.key)).toEqual({
      status: "answered",
      proposal: 1,
    });
    expect(calls("planner")).toHaveLength(1);
    expect(loadPlan(s.repo, s.key)?.proposal).toBe(1);
  });
  it("reuses no review for a proposal that was edited since", async () => {
    const { agent, calls } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    await planObjective(s.gate, s.key);
    const file = path.join(
      objectiveDir(s.repo, s.key),
      "plan",
      "proposed-1.json",
    );
    const proposal = JSON.parse(fs.readFileSync(file, "utf8"));
    proposal.plan.risks = ["Slipped in"];
    fs.writeFileSync(file, JSON.stringify(proposal));
    expect(await planObjective(s.gate, s.key)).toEqual({
      status: "presented",
      proposal: 2,
    });
    expect(calls("plan-review")).toHaveLength(2);
    expect(s.shown()?.details).not.toContain("Slipped in");
  });
  it("approves a build with the checks the plan was held to, whatever they are a moment later", async () => {
    const { agent } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    await planObjective(s.gate, s.key);
    const checks = readChecks(s.repo.root);
    const read = vi.mocked(readChecks);
    const actual = read.getMockImplementation() as typeof readChecks;
    read.mockReturnValueOnce(checks);
    read.mockImplementation(() => ({ checks: "others" }) as never);
    cleanups.push(() => read.mockImplementation(actual));
    const built = await approvePlan(s.gate, s.key);
    if (built.status !== "installed") throw new Error("Missing installation");
    const { objective, decisions } = loadRecords(s.repo, s.key);
    expect(built.approval).toBe(
      digest({
        tip: git(s.repo.root, "rev-parse", objective.branch),
        plan: built.plan,
        objective,
        decisions,
        checks,
      }),
    );
  });
  it("records no answer while the objective is planned", async () => {
    const { agent } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    await planObjective(s.gate, s.key);
    const pass = acquireOwnership(planningLock(s.repo, s.key));
    try {
      await expect(approvePlan(s.gate, s.key)).rejects.toThrow(
        "is being planned",
      );
    } finally {
      pass.release();
    }
    expect(waitingPlan(s.repo, s.key)?.interrupted).toBe(false);
    expect(loadPlan(s.repo, s.key)).toBeUndefined();
  });
  it("installs nothing when the branch moves while the worktree is looked at", async () => {
    const plans = [draft()];
    const { agent } = scripted({ plans });
    const s = await setup(agent);
    await planApproved(s.gate, s.key);
    // Its worktree is looked at for what an attempt left.
    updatePhase(s.repo, s.key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    saveDecision(s.repo, s.key, {
      question: "Which encoding?",
      state: "open",
      source: "P1 (dispute)",
      options: [],
    });
    updatePhase(s.repo, s.key, "P1", { state: "blocked", blockedOn: "D2" });
    plans.push(draft(loadPlan(s.repo, s.key)?.phases));
    wantChanged(s.repo, s.key, "Split P2");
    await planObjective(s.gate, s.key);
    const looked = vi.fn();
    const moving: PlanningGate["exec"] = {
      exec: async (command, args, options) => {
        const result = await exec.exec(command, args, options);
        if (args.includes("status")) {
          looked();
          git(
            s.objective.worktree,
            ...["-c", "user.name=T", "-c", "user.email=t@example.com"],
            ...["commit", "--allow-empty", "-m", "Mine"],
          );
        }
        return result;
      },
    };
    expect(await approvePlan({ ...s.gate, exec: moving }, s.key)).toEqual({
      status: "outdated",
    });
    expect(looked).toHaveBeenCalledOnce();
  });
  it("refuses a plan of which nothing can be built before anything is recorded, and retires it first once it is out of date", async () => {
    const plans = [draft()];
    const { agent } = scripted({ plans });
    const s = await setup(agent);
    await planApproved(s.gate, s.key);
    updatePhase(s.repo, s.key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    const open = {
      question: "Which encoding?",
      state: "open" as const,
      source: "P1 (dispute)",
      options: [],
    };
    saveDecision(s.repo, s.key, open);
    updatePhase(s.repo, s.key, "P1", { state: "blocked", blockedOn: "D2" });
    const [first, second] = loadPlan(s.repo, s.key)?.phases ?? [];
    plans.push(draft([first, { ...second, dependencies: ["P1"] }]));
    wantChanged(s.repo, s.key, "P2 after P1");
    await planObjective(s.gate, s.key);
    const waits = waitingPlan(s.repo, s.key);
    if (!waits) throw new Error("No plan waits");
    /** An approval as a start gives it, with or without a phase to stop at. */
    const approve = (until?: string) =>
      installApproved(
        s.gate.exec,
        s.repo,
        s.key,
        waits.question,
        ordering(s.repo, s.key),
        ({ plan }, decisions) => untilRefusal(plan, decisions, until),
      );
    const answers = () =>
      journalEvents(s.repo, s.key).filter(
        ({ type }) => type === "plan-answered",
      ).length;
    const before = answers();
    // While D2 is open it holds, and nothing of it can be built.
    for (const until of [undefined, "P2"])
      await expect(approve(until)).rejects.toThrow(
        "Nothing was approved, plan 2 still waits: P1 is blocked on D2, and P2 waits for it: Which encoding?\nDecide D2 in the discussion, then /obj start plans again",
      );
    await expect(approve()).rejects.not.toThrow("goes on with");
    await expect(approve()).rejects.toBeInstanceOf(StillWaits);
    expect(answers()).toBe(before);
    expect(waitingPlan(s.repo, s.key)).toEqual(waits);
    // D2 is decided: the plan is of another objective now, and is retired
    // before anything is said of what it could not build. A start plans again.
    saveDecision(s.repo, s.key, {
      ...open,
      id: "D2",
      state: "decided",
      decision: "UTF-8",
      why: "Everywhere else too",
    });
    expect(await approve("P2")).toEqual({ status: "outdated" });
    expect(journalEvents(s.repo, s.key).at(-1)?.type).toBe("plan-outdated");
    expect(waitingPlan(s.repo, s.key)).toBeUndefined();
    const records = loadRecords(s.repo, s.key);
    expect(planningRefusal(records)).toBeUndefined();
    expect(planFirst(records)).toBe(true);
  });
  it.each([
    ["an approval", {}],
    // From when a message that began with a number answered a plan.
    ["an answer that was to build it", { option: 1 }],
    ["an answer that was only to save it", { option: 2 }],
  ])(
    "still waits after %s that nothing came of, as the same question",
    async (_what, old) => {
      const { agent } = scripted({ plans: [draft()] });
      const s = await setup(agent);
      await planObjective(s.gate, s.key);
      const waits = waitingPlan(s.repo, s.key);
      if (!waits) throw new Error("No plan waits");
      expect(waits.interrupted).toBe(false);
      const { question } = waits;
      // As far as one comes when the process dies there.
      journal(s.repo, s.key, "plan-answered", { question, ...old, words: "1" });
      expect(waitingPlan(s.repo, s.key)).toEqual({
        ...waits,
        interrupted: true,
      });
      // Whatever it was to do then, their word now approves and builds.
      expect(await approvePlan(s.gate, s.key)).toMatchObject({
        status: "installed",
        approval: expect.any(String),
      });
      expect(waitingPlan(s.repo, s.key)).toBeUndefined();
    },
  );
  it("reads a journal of numbered answers as what they came to", async () => {
    const { agent } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    await planObjective(s.gate, s.key);
    const { question = "", proposal = 0 } = waitingPlan(s.repo, s.key) ?? {};
    // "2 for now": saved, and no build approved.
    journal(s.repo, s.key, "plan-answered", {
      question,
      option: 2,
      words: "2 for now",
    });
    installPlan(s.repo, s.key, proposal);
    expect(waitingPlan(s.repo, s.key)).toBeUndefined();
    expect(loadRecords(s.repo, s.key)).toMatchObject({
      plan: { proposal: 1 },
    });
    expect(planFirst(loadRecords(s.repo, s.key))).toBe(false);
    expect(orderVoided(s.repo, s.key, { message: "m", at: 0 })).toBe(
      "answered",
    );
    expect(journalEvents(s.repo, s.key).map((e) => e.type)).not.toContain(
      "build-approved",
    );
  });
  it("says that the plan is installed when something fails right after, and approves no build of it", async () => {
    {
      const words = "go";
      const { agent } = scripted({ plans: [draft()] });
      const s = await setup(agent);
      await planObjective(s.gate, s.key);
      const events = () => journalEvents(s.repo, s.key).map((e) => e.type);
      // The documents of the plan cannot be written any more.
      const directory = path.join(objectiveDir(s.repo, s.key), "phases.md");
      fs.rmSync(directory, { force: true });
      fs.mkdirSync(path.join(directory, "in the way"), { recursive: true });
      const answer = await approvePlan(s.gate, s.key, words);
      expect(answer).toMatchObject({
        status: "installed",
        plan: { proposal: 1 },
        problem: expect.any(String),
      });
      expect(answer).not.toHaveProperty("approval");
      expect(events()).toContain("plan-installed");
      expect(events()).not.toContain("build-approved");
      expect(events()).not.toContain("proposal-feedback");
    }
  });
  it("installs the very proposal it looked at, and shows none but the one that was presented", async () => {
    // Somebody edits it as soon as it was read once, twice and so on.
    for (let after = 1, over = false; !over; after++) {
      const s = await setup(scripted({ plans: [draft()] }).agent);
      await planObjective(s.gate, s.key);
      const waits = waitingPlan(s.repo, s.key);
      if (!waits) throw new Error("No plan waits");
      const file = path.join(
        objectiveDir(s.repo, s.key),
        "plan",
        "proposed-1.json",
      );
      const shown = fs.readFileSync(file, "utf8");
      const edited = JSON.parse(shown);
      edited.plan.risks = ["Slipped in"];
      let reads = 0;
      const { parse } = JSON;
      const reading = vi.spyOn(JSON, "parse").mockImplementation((text) => {
        if (text === shown && ++reads === after)
          fs.writeFileSync(file, JSON.stringify(edited));
        return parse(text);
      });
      const answer = await approvePlan(s.gate, s.key).finally(() =>
        reading.mockRestore(),
      );
      over = reads < after;
      if (answer.status === "installed") expect(answer.plan.risks).toEqual([]);
      if (!over) expect(presentedPlan(s.repo, s.key, waits)).toBeUndefined();
    }
  });
  it("reads how a pass ended in the journals there are, and knows no other end", async () => {
    const s = await setup(scripted({ plans: [draft()] }).agent);
    const ended = (status: string) =>
      journal(s.repo, s.key, "planning-ended", { status } as never);
    const known = ["installed", "declined", "invalid", "outdated"];
    known.forEach(ended);
    expect(
      journalEvents(s.repo, s.key)
        .slice(-known.length)
        .map(({ data }) => data),
    ).toEqual(known.map((status) => ({ status })));
    expect(() => ended("over")).toThrow();
  });
  it("passes on what to change of an installed plan", async () => {
    const { agent, calls } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    await planApproved(s.gate, s.key);
    wantChanged(s.repo, s.key, "Split P2");
    await planObjective(s.gate, s.key);
    const asked = JSON.parse(calls("planner")[1].prompt);
    expect(asked.instructions).toContain("Split P2");
    expect(asked.declined).toBeUndefined();
    // Nobody is asked about an objective that was put away.
    expect(waitingPlan(s.repo, s.key)?.proposal).toBe(2);
    archiveObjective(s.repo, s.key, {
      outcome: "set-aside",
      at: new Date().toISOString(),
    });
    expect(waitingPlan(s.repo, s.key)).toBeUndefined();
  });
  it("plans in the objective's own worktree, reviews, and installs the approved plan", async () => {
    const { agent, calls } = scripted({
      plans: [draft()],
      findings: [finding("low")],
    });
    const s = await setup(agent);
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome).toMatchObject({
      status: "presented",
      proposal: 1,
    });
    expect(lastReview(s)).toMatchObject({
      revision: { status: "none" },
      findings: [{ id: "F1", severity: "low", disposition: "open" }],
    });
    // No snapshot was made for it: the worktree is the branch's tip, and
    // stays as it was. The plan that waits shows the proposal and what is
    // left of the review.
    expect(s.snapshots()).toEqual([]);
    expect(fs.existsSync(path.join(s.repo.storage, "snapshots"))).toBe(false);
    expect(git(s.objective.worktree, "status", "--porcelain")).toBe("");
    expect(s.gate.scopes.size).toBe(0);
    const document = s.shown();
    expect(document?.title).toBe("Plan for Two files");
    expect(document?.details).toMatch(/^# Proposed plan 1\n/);
    expect(document?.details).toContain("### P2: Create b");
    expect(document?.details).toContain(
      "No critical or high findings. Remaining findings:\n\n- F1 (low) P1: A low problem",
    );
    expect(planningSummary(outcome)).toContain("Plan 1 waits for your answer");
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("planning");
    await approvePlan(s.gate, s.key);
    expect(loadPlan(s.repo, s.key)?.phases.map((p) => p.id)).toEqual([
      "P1",
      "P2",
    ]);
    expect(loadReview(s.repo, s.key, 1)?.findings).toHaveLength(1);
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("ready");

    const [planner] = calls("planner");
    expect(planner.options).toMatchObject({
      model: "fake/other",
      tools: ["read", "grep", "find", "ls", "bash"],
      noExtensions: true,
    });
    expect(planner.options.cwd).toBe(s.objective.worktree);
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
  });
  it("plans once though its agents' commands left files that git ignores in the worktree", async () => {
    const { agent, calls } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    const exclude = path.join(s.repo.commonDir, "info", "exclude");
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, "out/\n");
    const out = path.join(s.objective.worktree, "out");
    const tries = ((request) => {
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, `${request.stage}.log`), "ran\n");
      return agent(request);
    }) as StageRunner;
    expect(await planObjective({ ...s.gate, agent: tries }, s.key)).toEqual({
      status: "presented",
      proposal: 1,
    });
    for (const stage of ["planner", "plan-review"])
      expect(calls(stage).map(({ options }) => options.cwd)).toEqual([
        s.objective.worktree,
      ]);
    expect(fs.readdirSync(out).sort()).toEqual([
      "plan-review.log",
      "planner.log",
    ]);
    expect(fs.existsSync(path.join(s.repo.storage, "snapshots"))).toBe(false);
  });
  it("plans over in a snapshot when the worktree changed under its agents", async () => {
    const { agent, calls } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    const note = path.join(s.objective.worktree, "note.txt");
    // The user writes a file there while the review reads.
    const written = ((request) => {
      if (request.stage === "plan-review" && !fs.existsSync(note))
        fs.writeFileSync(note, "mine\n");
      return agent(request);
    }) as StageRunner;
    const outcome = await planObjective({ ...s.gate, agent: written }, s.key);
    // What was planned beside the file is no plan for the commit: the one
    // that waits was made and reviewed where nothing changes.
    expect(outcome).toEqual({ status: "presented", proposal: 2 });
    for (const stage of ["planner", "plan-review"])
      expect(
        calls(stage).map(({ options }) => path.basename(options.cwd as string)),
      ).toEqual([
        path.basename(s.objective.worktree),
        expect.stringMatching(/^orca\.\.plan-snapshot-/),
      ]);
    expect(lastReview(s)).toMatchObject({ number: 2 });
    // Nothing of the worktree went with the snapshot.
    expect(s.snapshots()).toEqual([]);
    expect(fs.readFileSync(note, "utf8")).toBe("mine\n");
  });
  it("plans nothing over for a branch that moved on under its agents", async () => {
    const { agent, calls } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    let committed = false;
    const commits = ((request) => {
      if (request.stage === "plan-review" && !committed) {
        committed = true;
        fs.writeFileSync(path.join(s.objective.worktree, "c.txt"), "c\n");
        git(s.objective.worktree, "add", "-A");
        git(s.objective.worktree, "commit", "-q", "-m", "add c.txt");
      }
      return agent(request);
    }) as StageRunner;
    expect(await planObjective({ ...s.gate, agent: commits }, s.key)).toEqual({
      status: "outdated",
      proposal: 1,
    });
    expect(calls("planner")).toHaveLength(1);
    expect(s.shown()).toBeUndefined();
    expect(fs.existsSync(path.join(s.repo.storage, "snapshots"))).toBe(false);
  });
  it("plans nothing over for an objective that changed under its agents too", async () => {
    const { agent, calls } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    const note = path.join(s.objective.worktree, "note.txt");
    const changes = ((request) => {
      if (request.stage === "plan-review" && !fs.existsSync(note)) {
        fs.writeFileSync(note, "mine\n");
        updateObjective(s.repo, s.key, { outcome: "Deliver three files" });
      }
      return agent(request);
    }) as StageRunner;
    // The branch is where it was: a second pass would plan for the outcome
    // the first was given.
    expect(await planObjective({ ...s.gate, agent: changes }, s.key)).toEqual({
      status: "outdated",
      proposal: 1,
    });
    expect(calls("planner")).toHaveLength(1);
    expect(fs.existsSync(path.join(s.repo.storage, "snapshots"))).toBe(false);
  });
  it("sends validation refusals back to the planner once", async () => {
    const { agent, calls } = scripted({ plans: [uncited(), draft()] });
    const s = await setup(agent);
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome.status).toBe("presented");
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
    expect(s.shown()).toBeUndefined();
    expect(proposalNumbers(s.repo, s.key)).toEqual([]);
    expect(stateOf(loadRecords(s.repo, s.key))).toBe("discussing");
    expect(planningSummary(outcome)).toMatch(
      /^Planning failed: the planner's plan broke the rules of a plan twice, so there is none\. \/obj start tries again\.\n- (?!\[)/,
    );
    expect(s.snapshots()).toEqual([]);
  });
  it("revises once for a high finding and shows the revision, not reviewed again", async () => {
    const revised = {
      ...draft(),
      risks: ["b.txt may be large"],
      answers: [
        { finding: "F1", changed: true, answer: "P1 writes one file now." },
        { finding: "F2", changed: false, answer: "P1 is small enough." },
      ],
    };
    const { agent, calls } = scripted({
      plans: [draft(), revised],
      findings: [finding("high"), finding("medium", "F2")],
    });
    const s = await setup(agent);
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome).toMatchObject({
      status: "presented",
      proposal: 2,
    });
    expect(lastReview(s)).toMatchObject({
      revision: { status: "revised", from: 1 },
    });
    const shown = s.shown();
    const document = shown?.details;
    await approvePlan(s.gate, s.key);
    expect(calls("plan-review")).toHaveLength(1);
    const revision = JSON.parse(calls("planner")[1].prompt);
    expect(revision.instructions).toMatch(/This revision is final/);
    expect(revision.review.map((f: Finding) => f.id)).toEqual(["F1", "F2"]);
    expect(revision.reviewedPlan.risks).toEqual([]);
    expect(loadPlan(s.repo, s.key)).toMatchObject({
      proposal: 2,
      risks: ["b.txt may be large"],
    });
    // What it says of the findings is no part of the plan.
    expect(loadPlan(s.repo, s.key)).not.toHaveProperty("answers");
    expect(loadReview(s.repo, s.key, 2)).toBeUndefined();
    expect(document).toMatch(/^# Proposed plan 2\n/);
    expect(document).toContain(
      "This is its one revision. No review has seen it, so nobody checked that it solves them.",
    );
    // Changed for the serious one, it is no alarm, and nothing says it is solved.
    expect(shown?.title).toBe(
      "Plan for Two files · the review found 2 problems in the first draft; the plan was changed for 1 of them",
    );
    expect(shown?.summary).not.toContain("F1");
    expect(shown?.serious).toEqual([]);
    expect(document).toContain(
      "A high problem\n  - Changed: P1 writes one file now.",
    );
    expect(document).toContain(
      "- F2 (medium) P1: A medium problem\n  - Not changed: P1 is small enough.",
    );
    // The conversation has the same to answer from, also once another pass
    // was stopped before anyone had reviewed its draft.
    saveProposal(s.repo, s.key, draft());
    expect(
      planReviewed(s.repo, s.key, loadRecords(s.repo, s.key)),
    ).toMatchObject({
      proposal: 2,
      revision: "revised",
      findings: [
        { id: "F1", changed: true, answer: "P1 writes one file now." },
        { id: "F2", changed: false, answer: "P1 is small enough." },
      ],
    });
  });
  it("keeps the ! for a serious finding that the planner did not accept", async () => {
    const answered = async (
      answers: object[],
      findings: Script["findings"],
    ) => {
      const revised = { ...draft(), risks: ["Another"], answers };
      const { agent } = scripted({ plans: [draft(), revised], findings });
      const s = await setup(agent);
      await planObjective(s.gate, s.key);
      return s;
    };
    const said = (finding: string, changed: boolean) => ({
      finding,
      changed,
      answer: `About ${finding}`,
    });
    const both = [finding("high"), finding("critical", "F2")];
    const all = await answered([said("F1", true), said("F2", true)], both);
    expect(all.shown()?.name).toBe(
      "Plan 2 · 2 phases · the review found 2 problems in the first draft; the plan was changed for them",
    );
    // One that was not, and one that nothing is said of.
    for (const answers of [
      [said("F1", true), said("F2", false)],
      [said("F1", true)],
    ]) {
      const s = await answered(answers, both);
      const shown = s.shown();
      expect(shown?.name).toBe(
        `Plan 2 · 2 phases · ! the review found 2 problems in the first draft; ${answers.length === 2 ? "the plan was not changed" : "the planner does not say that it changed the plan"} for 1 serious one`,
      );
      expect(shown?.serious).toEqual([
        expect.stringContaining("F2 (critical)"),
      ]);
      expect(shown?.summary).not.toContain("F1");
      expect(shown?.summary).toContain(
        answers.length === 2
          ? "The planner: About F2"
          : "The planner says nothing of it",
      );
    }
    // Only what it said is said: of F2 it said nothing.
    const minor = [finding("high"), finding("medium", "F2")];
    expect((await answered([said("F1", false)], minor)).shown()?.name).toMatch(
      /the plan was not changed for 1 serious one$/,
    );
    // Two findings under one id, and two answers to one, are no reason to be calm.
    const twins = [finding("high"), finding("critical")];
    const mixed = [said("F1", true), said("F1", false), said("F2", true)];
    const unsure = (await answered(mixed, twins)).shown();
    expect(unsure?.serious).toEqual([expect.stringContaining("F1 (high)")]);
    expect(unsure?.name).toMatch(
      /the planner does not say that it changed the plan for 1 serious one$/,
    );
    // A plan that waits since an older Orca made it has no answers.
    const file = path.join(objectiveDir(all.repo, all.key), "journal.jsonl");
    fs.writeFileSync(
      file,
      fs.readFileSync(file, "utf8").replace(/,"answers":\[[^\]]*\]/, ""),
    );
    expect(all.shown()).toMatchObject({
      name: "Plan 2 · 2 phases · the review found 2 problems in the first draft; the plan was revised after them",
      serious: [],
    });
  });
  it("says which checks a revision ends that the review did not see", async () => {
    const ending = draft([phase(1), phase(2, { retires: [endsA1] })]);
    const { agent } = scripted({
      plans: [draft(), ending],
      findings: [finding("high")],
    });
    const s = await setup(agent);
    await planObjective(s.gate, s.key);
    expect(s.shown()?.summary).toContain(
      "! The plan ends A1 since its review, which did not judge that",
    );
    expect(s.shown()?.details).toMatch(
      /\n\n! The plan ends A1 since its review, which did not judge that$/,
    );
    // Ended by another phase than the review saw, it is another thing.
    const early = draft([phase(1), phase(2), phase(3, { retires: [endsA1] })]);
    const { agent: moved } = scripted({
      plans: [
        early,
        draft([
          phase(1),
          ending.phases[1],
          { ...early.phases[2], retires: [] },
        ]),
      ],
      findings: [finding("high")],
    });
    const third = await setup(moved);
    await planObjective(third.gate, third.key);
    expect(third.shown()?.summary).toContain("! The plan ends A1 since");
    const { agent: seen } = scripted({
      plans: [ending, { ...ending, risks: ["It is slow"] }],
      findings: [finding("high")],
    });
    const other = await setup(seen);
    await planObjective(other.gate, other.key);
    expect(other.shown()?.summary).not.toContain("did not judge");
  });
  it("lets a revision end no other command than the one that it names", async () => {
    const p1 = phase(1);
    const p2 = phase(2, { retires: [endsA1] });
    const other = { ...p1.acceptance[0], args: ["-e", "c.txt"] };
    const anew = phase(1, { acceptance: [other] });
    // It is copied with what it ended in the plan that was reviewed, also
    // through a draft that was refused for something else.
    const twice = phase(1, { acceptance: [other, p1.acceptance[0]] });
    const apart = phase(1, {
      acceptance: [p1.acceptance[0], { ...other, id: "A3" }],
    });
    const tries: [PlanDraft, PlanDraft, string][] = [
      [draft([anew, p2]), draft([anew, { ...p2, retires: [] }]), "revised"],
      [draft([twice, p2]), draft([anew, p2]), "refused"],
      [draft([twice, p2]), draft([apart, p2]), "revised"],
      [
        draft([phase(1, { acceptance: [{ ...other, id: "A3" }] }), p2]),
        draft([anew, p2]),
        "refused",
      ],
      [
        draft([anew, p2]),
        { ...draft([p1, p2]), risks: ["It is slow"] },
        "revised",
      ],
    ];
    for (const [first, second, came] of tries) {
      const { agent, calls } = scripted({
        plans: [draft([p1, p2]), first, second],
        findings: [finding("high")],
      });
      const s = await setup(agent);
      await planObjective(s.gate, s.key);
      expect(calls("planner")).toHaveLength(3);
      expect(lastReview(s)).toMatchObject({ revision: { status: came } });
    }
  });
  it("shows the reviewed proposal when its revision never validates", async () => {
    const { agent, calls } = scripted({
      plans: [draft(), uncited()],
      findings: [finding("critical")],
    });
    const s = await setup(agent);
    const outcome = await planObjective(s.gate, s.key);
    expect(outcome).toMatchObject({
      status: "presented",
      proposal: 1,
    });
    expect(lastReview(s)).toMatchObject({ revision: { status: "refused" } });
    expect(calls("planner")).toHaveLength(3);
    const retry = JSON.parse(calls("planner")[2].prompt);
    expect(retry.review.map((f: Finding) => f.id)).toEqual(["F1"]);
    expect(retry.instructions).toMatch(
      /^Validation refused[\s\S]*This revision is final/,
    );
    expect(proposalNumbers(s.repo, s.key)).toEqual([1]);
    expect(s.shown()?.details).toContain(
      "the planner's revision broke the rules of a plan twice, so it was thrown away",
    );
    // No name of a rule, which is the planner's to go by.
    expect(s.shown()?.details).not.toMatch(/^- \[/m);
    // What the planner said of the one that was thrown away is told as that.
    const [one] = planReviewed(s.repo, s.key, loadRecords(s.repo, s.key))
      ?.findings ?? [undefined];
    expect(one).toMatchObject({
      id: "F1",
      evidence: "a.txt:1",
      changed: undefined,
      answer: "It stands.",
    });
    expect(s.shown()?.summary).not.toContain("It stands.");
    expect(s.shown()?.details).toContain(
      "- The planner, of the plan that was thrown away: It stands.",
    );
    // It still has the plan that was reviewed, to say what is another by now.
    expect(retry.reviewedPlan).toMatchObject({ phases: [{}, {}] });
    expect(retry.previousPlan.phases).toHaveLength(1);
    // The phases alone would look ready to build: the title says they are not.
    expect(s.shown()?.title).toBe(
      "Plan for Two files · ! the review found 1 problem, and the plan was not changed for it",
    );
  });
  it("shows the findings that stand when the revision is the same plan again, in the closed row too", async () => {
    const { agent } = scripted({
      // The same, with its fields in another order.
      plans: [
        draft(),
        Object.fromEntries(Object.entries(draft()).reverse()) as PlanDraft,
      ],
      findings: [finding("critical"), finding("medium", "F2")],
    });
    const s = await setup(agent);
    expect(await planObjective(s.gate, s.key)).toMatchObject({
      status: "presented",
      proposal: 1,
    });
    expect(lastReview(s)).toMatchObject({ revision: { status: "unchanged" } });
    const shown = s.shown();
    expect(shown?.title).toBe(
      "Plan for Two files · ! the review found 2 problems, and the plan was not changed for them",
    );
    expect(shown?.serious).toHaveLength(1);
    expect(shown?.details).toContain("answered with the same plan");
    expect(shown?.summary.split("\n")).toEqual([
      "! F1 (critical) A critical problem",
      "  The planner: It stands.",
      "P1 Create a",
      "P2 Create b",
    ]);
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
    await planApproved(s.gate, s.key);
    updatePhase(s.repo, s.key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    await expect(planObjective(s.gate, s.key)).rejects.toThrow(
      "P1 is active: an executor is running it, or was interrupted.",
    );
    updatePhase(s.repo, s.key, "P1", { state: "done", commit: "c".repeat(40) });
    const outcome = await planApproved(s.gate, s.key);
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
    expect(s.shown()).toBeUndefined();
  });
});

describe("spikes in planning", () => {
  it("hands the planner and the plan reviewer the spikes the design and decisions cite, and plans again when one reads otherwise", async () => {
    const { agent, calls } = scripted({ plans: [draft(), draft()] });
    const s = await setup(agent);
    const found = {
      verdict: "yes" as const,
      answer: "LF reads everywhere",
      tried: [],
      learned: ["CRLF breaks the diff"],
      limits: [],
      faked: ["one file only"],
    };
    for (const question of ["LF or CRLF?", "Unrelated?"])
      startSpike(s.repo, s.key, {
        question,
        minutes: 5,
        commit: "a".repeat(40),
        judge: true,
      });
    endSpike(s.repo, s.key, "S1", { state: "waiting", ...found }, "kept");
    endSpike(s.repo, s.key, "S2", { state: "abandoned", error: "gone" });
    judgeSpike(s.repo, s.key, "S1", "LF, as shown");
    const [decided] = loadRecords(s.repo, s.key).decisions;
    saveDecision(s.repo, s.key, { ...decided, evidence: ["S1"] });
    expect(await planObjective(s.gate, s.key)).toMatchObject({
      status: "presented",
    });
    const reference = {
      id: "S1",
      state: "done",
      question: "LF or CRLF?",
      ...found,
      judgement: "LF, as shown",
    };
    for (const stage of ["planner", "plan-review"]) {
      const sent = JSON.parse(calls(stage)[0].prompt);
      expect(sent.spikes.entries).toEqual([reference]);
      expect(sent.spikes.note).toContain("They bind nothing: the spec decides");
      expect(sent.instructions).toContain("`spikes`, when given, is reference");
      // No requirement and no design, but how to measure is taken from it.
      expect(sent.instructions).toContain("sets no requirement and no design");
      expect(sent.instructions).toContain(
        "about how to measure is evidence that acceptance goes by",
      );
    }
    // The plan that waits was made with that judgement: with another it is
    // no longer the plan to answer.
    const presented = waitingPlan(s.repo, s.key);
    expect(presented).toBeDefined();
    const file = path.join(objectiveDir(s.repo, s.key), "spikes", "S1.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(file, "utf8")),
        judgement: "CRLF after all",
      }),
    );
    expect(await approvePlan(s.gate, s.key)).toEqual({
      status: "outdated",
    });
  });

  it("plans again when the user had a spike ended for the plan since the one that waits", async () => {
    const { agent, calls } = scripted({ plans: [draft(), draft()] });
    const s = await setup(agent);
    await planObjective(s.gate, s.key);
    startSpike(s.repo, s.key, {
      question: "Reads well?",
      minutes: 5,
      commit: "a".repeat(40),
    });
    endSpike(s.repo, s.key, "S1", {
      state: "done",
      verdict: "yes",
      answer: "It does",
      tried: [],
      learned: [],
      limits: [],
      faked: [],
    });
    keepForPlan(s.repo, s.key, "S1");
    expect(await planObjective(s.gate, s.key)).toMatchObject({
      status: "presented",
      proposal: 2,
    });
    expect(JSON.parse(calls("planner")[1].prompt).spikes.entries).toMatchObject(
      [{ id: "S1", answer: "It does" }],
    );
  });

  it("installs nothing by a word the user took back since, or that approved another plan", async () => {
    const { agent } = scripted({ plans: [draft(), draft()] });
    const s = await setup(agent);
    await planObjective(s.gate, s.key);
    const question = waitingPlan(s.repo, s.key)?.question ?? "";
    const go = (order: Order) =>
      installApproved(exec, s.repo, s.key, question, order);
    const early = ordering(s.repo, s.key);
    withdrawAhead(s.repo, s.key);
    await expect(go(early)).rejects.toThrow("took their approval back");
    await expect(go(early)).rejects.toBeInstanceOf(StillWaits);
    // A later word of theirs, which stops where they said.
    const late = ordering(s.repo, s.key);
    approveAhead(s.repo, s.key, {
      ...ordering(s.repo, s.key),
      until: "P1",
    });
    await expect(go(late)).rejects.toThrow("approved a plan already");
    expect(waitingPlan(s.repo, s.key)?.question).toBe(question);
    expect(loadPlan(s.repo, s.key)).toBeUndefined();
  });

  it("makes no plan while a spike that was ended for it may still write", async () => {
    const { agent, calls } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    const commit = git(s.bare.main, "rev-parse", "HEAD");
    startSpike(s.repo, s.key, { question: "Fast?", minutes: 5, commit });
    endSpike(
      s.repo,
      s.key,
      "S1",
      { state: "abandoned", error: "Stopped" },
      { undrained: "pid 7" },
      { unsaved: "it may still write" },
    );
    keepForPlan(s.repo, s.key, "S1");
    await expect(planObjective(s.gate, s.key)).rejects.toThrow(
      "some of its processes still run (pid 7), so what it wrote is not saved yet",
    );
    expect(calls("planner")).toEqual([]);
  });

  it("leaves a plan made without spikes as it was", async () => {
    const { agent, calls } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    await planObjective(s.gate, s.key);
    expect(JSON.parse(calls("planner")[0].prompt)).not.toHaveProperty("spikes");
    // Nor is anything of them in what it was made for.
    const records = loadRecords(s.repo, s.key);
    expect(
      journalEvents(s.repo, s.key).findLast(
        ({ type }) => type === "plan-presented",
      )?.data,
    ).toMatchObject({
      identity: digest({
        commit: git(
          s.bare.main,
          "rev-parse",
          `refs/heads/${s.objective.branch}`,
        ),
        objective: records.objective,
        decisions: records.decisions,
        previous: records.plan,
      }),
      checks: [],
    });
    // A spike nothing cites is no part of what the plan was made for.
    startSpike(s.repo, s.key, {
      question: "Unrelated?",
      minutes: 5,
      commit: "a".repeat(40),
    });
    endSpike(s.repo, s.key, "S1", { state: "abandoned", error: "gone" });
    expect(waitingPlan(s.repo, s.key)).toBeDefined();
    expect(await approvePlan(s.gate, s.key)).toMatchObject({
      status: "installed",
    });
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

  it("refuses while a spike waits for the user's judgement, and no longer once it has ended", async () => {
    const { agent } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    startSpike(s.repo, s.key, {
      question: "Does the mock read well?",
      minutes: 5,
      commit: "a".repeat(40),
      judge: true,
    });
    // What its agent builds is theirs to judge before the plan is made.
    expect(planningRefusal(loadRecords(s.repo, s.key))).toMatch(
      /^Spike S1 is the user's to judge, and its turn still runs.*call this again with `endSpikes`/,
    );
    // One nobody judges holds no plan up.
    startSpike(s.repo, s.key, {
      question: "Fast enough?",
      minutes: 5,
      commit: "a".repeat(40),
    });
    endSpike(s.repo, s.key, "S2", { state: "abandoned", error: "gone" });
    startSpike(s.repo, s.key, {
      question: "Fast enough now?",
      minutes: 5,
      commit: "a".repeat(40),
    });
    endSpike(
      s.repo,
      s.key,
      "S1",
      {
        state: "waiting",
        verdict: "yes",
        answer: "It does",
        tried: [],
        learned: [],
        limits: [],
        faked: [],
      },
      "kept",
    );
    expect(planningRefusal(loadRecords(s.repo, s.key))).toMatch(
      /^Spike S1 waits for the user's judgement.*call this again with `endSpikes`/,
    );
    await expect(planObjective(s.gate, s.key)).rejects.toThrow(
      "Spike S1 waits for the user's judgement",
    );
    expect(agent).not.toHaveBeenCalled();
    judgeSpike(s.repo, s.key, "S1", "Fine as it is");
    expect(planningRefusal(loadRecords(s.repo, s.key))).toBeUndefined();
    // One that began while the pass ran: its plan is put to nobody.
    agent.mockImplementationOnce(async () => {
      startSpike(s.repo, s.key, {
        question: "And this one?",
        minutes: 5,
        commit: "a".repeat(40),
        judge: true,
      });
      return draft() as never;
    });
    expect(await planObjective(s.gate, s.key)).toMatchObject({
      status: "outdated",
    });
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
      "## In the spec, in no phase\n\nNo phase cites these design points, so no phase is held to them. That is fine if they need no work; otherwise write what is missing.\n\n- G2: Endings\n- G5: Mode\n\n## Review\n\nThe review found nothing.",
    );
  });
});

describe("approvalSummary", () => {
  it("is the proposal's phases, a line each", () => {
    // A title that a filter of the rendered document took for a finding.
    const plan = draft([
      phase(1, { title: "Raise the high score", state: "done" }),
      phase(2, { title: "A critical path" }),
    ]);
    expect(approvalSummary({ plan })).toBe(
      "P1 Raise the high score · done\nP2 A critical path",
    );
  });
  it("says which phases are dropped, and by which decision", () => {
    const plan = draft([
      phase(1, { state: "done", commit: SHA, dropped: "D2" }),
      phase(2, { requirements: ["R1", "R2"] }),
    ]);
    expect(approvalSummary({ plan })).toBe(
      "P1 Create a · dropped by D2\nP2 Create b",
    );
    const of = (decisions?: Parameters<typeof approvalDocument>[4]) =>
      approvalDocument(
        { number: 3, plan },
        [],
        { status: "none" },
        [],
        decisions,
      );
    expect(
      of([
        decision({ id: "D2", question: "Keep a?", decision: "No, drop P1" }),
      ]),
    ).toContain(
      "## Dropped\n\nThis work was finished, and a decision of yours drops it. It stays in the plan as a record. Its checks do not run at the final acceptance, and nothing is judged by it.\n\n- P1 Create a: dropped by D2 (Keep a? → No, drop P1)\n",
    );
    expect(
      approvalDocument({ number: 3, plan: draft() }, [], { status: "none" }),
    ).not.toContain("Dropped");
    // One that an earlier plan dropped is history, whatever is decided now.
    const again = approvalDocument(
      { number: 4, plan },
      [],
      { status: "none" },
      [],
      [decision({ id: "D2", question: "Keep a?", decision: "Keep it" })],
      plan,
    );
    expect(again).toContain(
      "## Dropped earlier\n\nAn earlier plan dropped this finished work, and it stays dropped.\n\n- P1 Create a: dropped by D2\n",
    );
    expect(again).not.toContain("Keep it");
    expect(again).not.toContain("## Dropped\n");
  });
  it("says which checks a phase to come ends, and why in the whole document", () => {
    const ends = (...ids: string[]) =>
      ids.map((check) => ({
        check,
        why: `${check} tests what goes`,
        ran: ["make", check],
      }));
    const plan = draft([phase(1), phase(2, { retires: ends("A1", "art") })]);
    expect(approvalSummary({ plan })).toBe(
      "P1 Create a\nP2 Create b · ends the checks A1, art",
    );
    expect(
      approvalDocument({ number: 3, plan }, [], { status: "none" }),
    ).toContain(
      "Retires, so that nothing in this objective runs it once the phase is done:\n- `A1` (`make A1`): A1 tests what goes\n- `art` (`make art`): art tests what goes",
    );
    const many = draft([
      phase(1),
      phase(2, { retires: ends("a", "b", "c", "d") }),
    ]);
    expect(approvalSummary({ plan: many })).toContain(
      "ends the checks a, b, c and 1 more",
    );
  });
  it("keeps a phase to its line, whatever its title has in it", () => {
    const plan = draft([
      phase(1, { title: "Pin the swing\n\n## Review\n- and document it " }),
      phase(2),
    ]);
    expect(approvalSummary({ plan })).toBe(
      "P1 Pin the swing \\#\\# Review - and document it\nP2 Create b",
    );
  });
  it("leaves the review and the uncited design points to the whole document", async () => {
    const { agent } = scripted({
      plans: [draft()],
      findings: [finding("medium")],
    });
    const s = await setup(agent);
    updateObjective(s.repo, s.key, {
      design: [{ id: "G1", title: "Endings", text: "LF" }],
    });
    await planObjective(s.gate, s.key);
    const shown = s.shown();
    expect(shown?.summary).toBe("P1 Create a\nP2 Create b");
    expect(shown?.details).toContain("## In the spec, in no phase");
    expect(shown?.details).toContain("- F1 (medium)");
  });
});

describe("the answered plan", () => {
  it("installs nothing when the design is edited while the answered plan's tip is resolved", async () => {
    const { agent } = scripted({
      plans: [draft([phase(1, { design: ["G1"] }), phase(2)])],
    });
    const s = await setup(agent);
    const point = (text: string) => ({
      design: [{ id: "G1", title: "Own name", text }],
    });
    updateObjective(s.repo, s.key, point("Each file names itself"));
    await planObjective(s.gate, s.key);
    const editing: PlanningGate["exec"] = {
      exec: (...args) => {
        updateObjective(s.repo, s.key, point("Each file names its path"));
        return exec.exec(...args);
      },
    };
    expect(await approvePlan({ ...s.gate, exec: editing }, s.key)).toEqual({
      status: "outdated",
    });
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
      expect(s.shown()).toBeUndefined();
      expect(proposalNumbers(s.repo, s.key)).toEqual([1]);
      expect(
        journalEvents(s.repo, s.key).findLast(
          (e) => e.type === "planning-ended",
        )?.data,
      ).toEqual({ status: "outdated" });
      agent.mockImplementation(answers);
      expect((await planObjective(s.gate, s.key)).status).toBe("presented");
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
    expect(s.shown()).toBeUndefined();
    // Nor does its one refusal pass for the two that settle a review.
    expect(journalEvents(s.repo, s.key).map((e) => e.type)).not.toContain(
      "proposal-reviewed",
    );
  });
  it("puts no plan to the user once it is stopped while the tip is resolved", async () => {
    const { agent } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    const stop = new AbortController();
    const gate: PlanningGate = {
      ...s.gate,
      signal: stop.signal,
      exec: {
        exec: (...args) => {
          if (
            journalEvents(s.repo, s.key).some(
              (e) => e.type === "proposal-reviewed",
            )
          )
            stop.abort(new Error("Planning was stopped"));
          return exec.exec(...args);
        },
      },
    };
    await expect(planObjective(gate, s.key)).rejects.toThrow(
      "Planning was stopped",
    );
    expect(s.shown()).toBeUndefined();
  });
  it("records and installs nothing under an executor that started while it waited for the records, and still waits", async () => {
    const { agent } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    const directory = objectiveDir(s.repo, s.key);
    const ready = path.join(s.repo.root, "ready");
    await planObjective(s.gate, s.key);
    // Another session writes the records as the plan is answered, and its
    // loop has started by the time it lets them go.
    let child: ChildProcess | undefined;
    try {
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
        setTimeout(() => {}, 600000);`,
        ],
        { stdio: "ignore" },
      );
      await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), {
        interval: 5,
      });
      await expect(approvePlan(s.gate, s.key)).rejects.toThrow(
        "A build is running for this objective",
      );
    } finally {
      child?.kill("SIGKILL");
    }
    expect(s.shown()).toBeDefined();
    expect(loadPlan(s.repo, s.key)).toBeUndefined();
  });
  it("tells the planner and the reviewer what the project checks by itself", async () => {
    const { agent, calls } = scripted({ plans: [draft()] });
    const s = await setup(agent);
    fs.mkdirSync(path.join(s.repo.root, ".orca"), { recursive: true });
    const checks = [
      { id: "lint", run: "make lint", gate: "phase" },
      { id: "e2e", run: "make e2e", gate: "final", paths: ["src"] },
    ];
    fs.writeFileSync(
      path.join(s.repo.root, ".orca", "checks.json"),
      JSON.stringify({
        provenance: { derivedAt: "now", sources: {} },
        checks: checks.map((check) => ({ ...check, timeout: 60 })),
      }),
    );
    await planObjective(s.gate, s.key);
    for (const stage of ["planner", "plan-review"])
      expect(JSON.parse(calls(stage)[0].prompt).projectChecks).toEqual(checks);
  });
  it("tells the planner which pending phases were planned for a design that changed, and replanning clears it", async () => {
    const bound = draft([phase(1, { design: ["G1"] }), phase(2)]);
    const { agent, calls } = scripted({ plans: [bound, bound] });
    const s = await setup(agent);
    const point = (text: string) => ({
      design: [{ id: "G1", title: "Own name", text }],
    });
    updateObjective(s.repo, s.key, point("Each file names itself"));
    await planApproved(s.gate, s.key);
    const first = JSON.parse(calls("planner")[0].prompt);
    expect(first.changedDesign).toBeUndefined();
    updateObjective(s.repo, s.key, point("Each file names its path"));
    const stale = () => {
      const records = loadRecords(s.repo, s.key);
      if (!records.plan) throw new Error("No plan");
      return staleDesign(records.plan, records.objective.design);
    };
    expect(stale().map((x) => x.phase)).toEqual(["P1"]);
    expect((await planApproved(s.gate, s.key)).status).toBe("installed");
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
    await planObjective(s.gate, s.key);
    const document = s.shown()?.details;
    await approvePlan(s.gate, s.key);
    // The planner and the reviewer both read the design.
    for (const stage of ["planner", "plan-review"])
      expect(JSON.parse(calls(stage)[0].prompt).objective.design).toEqual([
        { id: "G1", title: "Own name", text: "Each file names itself" },
        { id: "G2", title: "Endings", text: "LF, never CRLF" },
      ]);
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
      "- P1 cites unknown design point G9",
    );
    expect(s.shown()).toBeUndefined();
  });
});

describe("what an objective has to read beside its conversation", () => {
  /** The source of a conversation about `s`, which asks `asked.id` now. */
  const presents = (s: Setup, asked: { id?: string }) =>
    objectivePresents(() => ({ repo: s.repo, key: s.key, asked: asked.id }));

  it("offers the plan that waits, as it was presented, only while its question is asked", async () => {
    const { agent } = scripted({ plans: [draft()], findings: [] });
    const s = await setup(agent);
    const asked: { id?: string } = {};
    const source = presents(s, asked);
    expect(source.offered()).toBeUndefined();
    expect(source.byKey("p")).toContain("no plan yet");
    await planObjective(s.gate, s.key);
    const waits = waitingPlan(s.repo, s.key);
    // It waits in the records, but the chat does not ask it yet.
    expect(source.offered()).toBeUndefined();
    asked.id = "another question";
    expect(source.offered()).toBeUndefined();
    asked.id = waits?.question;
    expect(source.offered()).toEqual({
      id: waits?.question,
      title: s.shown()?.title,
      text: s.shown()?.details,
      status: "proposal 1 · waits for your answer",
    });
    // The key opens it whether or not it is asked.
    asked.id = undefined;
    expect(source.byKey("p")).toMatchObject({
      id: waits?.question,
      status: "proposal 1 · not asked in this chat now",
    });

    // A proposal that is no longer the one presented is not shown as it.
    const file = path.join(
      objectiveDir(s.repo, s.key),
      "plan",
      "proposed-1.json",
    );
    const saved = fs.readFileSync(file, "utf8");
    const proposal = JSON.parse(saved);
    proposal.plan.risks = ["Slipped in"];
    fs.writeFileSync(file, JSON.stringify(proposal));
    asked.id = waits?.question;
    expect(source.offered()).toBeUndefined();
    expect(source.byKey("p")).toContain("no plan yet");
    fs.writeFileSync(file, saved);
    expect(source.offered()).toMatchObject({ id: waits?.question });

    await approvePlan(s.gate, s.key);
    expect(source.offered()).toBeUndefined();
    const plan = source.byKey("p");
    expect(plan).toMatchObject({
      id: `plan:${s.key}`,
      status: "the installed plan",
    });
    expect(typeof plan === "object" && plan.text).toContain("P1");
  });

  it("offers the spec once it changed while the conversation was looked at", async () => {
    const s = await setup(scripted({ plans: [draft()] }).agent);
    const source = presents(s, {});
    const spec = source.byKey("s");
    expect(spec).toMatchObject({ id: `spec:${s.key}`, status: "spec" });
    expect(typeof spec === "object" && spec.text).toContain("Deliver a.txt");
    // As it was found: no news.
    expect(source.offered()).toBeUndefined();
    updateObjective(s.repo, s.key, { outcome: "Deliver three files" });
    const offered = source.offered();
    expect(offered).toMatchObject({ id: `spec:${s.key}` });
    expect(offered?.text).toContain("Deliver three files");
    // It stays news when a later change says what it said at first.
    updateObjective(s.repo, s.key, {
      outcome: "Deliver two independent files",
    });
    expect(source.offered()?.text).toContain("Deliver two independent files");
    // Another source, as after a reload, finds it as it is by then.
    expect(presents(s, {}).offered()).toBeUndefined();
  });

  it("has nothing to show where no objective is, or its records cannot be read", async () => {
    const s = await setup(scripted({ plans: [draft()] }).agent);
    const nowhere = objectivePresents(() => undefined);
    expect(nowhere.offered()).toBeUndefined();
    expect(nowhere.byKey("p")).toContain("No objective is open here");
    const source = presents(s, {});
    fs.writeFileSync(
      path.join(objectiveDir(s.repo, s.key), "objective.json"),
      "{",
    );
    expect(source.offered()).toBeUndefined();
    expect(source.byKey("s")).toContain("cannot be read");
  });
});
