import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Finding } from "../../../src/workflows/orca/contracts.ts";
import type {
  InstalledPlan,
  ReportPhase,
} from "../../../src/workflows/orca/objective.ts";
import {
  addAdHocPhase,
  addBaseline,
  archiveObjective,
  createObjective,
  installPlan,
  journal,
  journalEvents,
  loadBaseline,
  loadDecisions,
  loadInvestigations,
  loadObjective,
  loadPlan,
  loadProposal,
  loadRecords,
  loadReport,
  loadResearch,
  loadReview,
  objectiveDir,
  objectiveKeys,
  pendingProposal,
  provisioningOutcome,
  restoreDeliverable,
  saveDecision,
  saveInvestigation,
  saveProposal,
  saveReport,
  saveResearch,
  saveReview,
  stateOf,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";
import { BASE, draft, phase, SHA } from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
function repo(): Repository {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-objective-")),
  );
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    commonDir: path.join(root, ".bare"),
    root,
    storage: path.join(root, ".orca", "pi"),
  };
}
const NOW = new Date("2026-11-06T12:00:00Z");
const KEY = "20261106-120000-two-files";
/** A created objective, past the discussion: R1, R2, C1, decided D1. */
function discussed(r = repo()): Repository {
  createObjective(r, {
    slug: "two-files",
    title: "Two files",
    base: { ref: "main", commit: BASE },
    worktree: path.join(r.root, "orca-two-files"),
    now: NOW,
  });
  updateObjective(r, KEY, {
    outcome: "Deliver two independent files",
    requirements: [
      { id: "R1", text: "Deliver a.txt" },
      { id: "R2", text: "Deliver b.txt" },
    ],
    constraints: [{ id: "C1", text: "Write nothing outside a.txt and b.txt" }],
  });
  saveDecision(r, KEY, {
    question: "Which line ending?",
    state: "decided",
    source: "discussion",
    options: ["LF", "CRLF"],
    decision: "LF",
  });
  return r;
}
const read = (r: Repository, name: string) =>
  fs.readFileSync(path.join(objectiveDir(r, KEY), name), "utf8");

describe("objective storage", () => {
  it("creates an objective's records and documents under its key", () => {
    const r = repo();
    const objective = createObjective(r, {
      slug: "two-files",
      title: "Two files",
      base: { ref: "main", commit: BASE },
      worktree: "/wt",
      now: NOW,
    });
    expect(objective).toMatchObject({
      key: KEY,
      branch: "feature/two-files",
      outcome: "",
      requirements: [],
    });
    expect(objectiveDir(r, KEY)).toBe(
      path.join(r.root, ".orca", "pi", "objectives", KEY),
    );
    expect(fs.readdirSync(objectiveDir(r, KEY)).sort()).toEqual([
      "decisions.json",
      "decisions.md",
      "journal.jsonl",
      "objective.json",
      "objective.md",
      "phases.md",
      "report.json",
      "report.md",
    ]);
    expect(objectiveKeys(r)).toEqual([KEY]);
    expect(stateOf(loadRecords(r, KEY))).toBe("discussing");
    expect(journalEvents(r, KEY).map((e) => e.type)).toEqual(["created"]);
    expect(() =>
      createObjective(r, {
        slug: "two-files",
        title: "Again",
        base: { ref: "main", commit: BASE },
        worktree: "/wt",
        now: NOW,
      }),
    ).toThrow("already exists");
    expect(() => objectiveDir(r, "../escape")).toThrow("Invalid objective key");
  });
  it("writes the discussion's content but never the identity", () => {
    const r = discussed();
    const updated = updateObjective(r, KEY, {
      direction: ["Keep it small"],
      // Not content: ignored.
      ...({ slug: "other", branch: "x" } as object),
    });
    expect(updated).toMatchObject({
      slug: "two-files",
      branch: "feature/two-files",
    });
    expect(loadObjective(r, KEY).direction).toEqual(["Keep it small"]);
    expect(read(r, "objective.md")).toContain("- Keep it small");
    expect(() =>
      updateObjective(r, KEY, {
        requirements: [
          { id: "R1", text: "a" },
          { id: "R1", text: "b" },
        ],
      }),
    ).toThrow("Duplicate requirement ids");
  });
  it("adds decisions under the next id and replaces them by id", () => {
    const r = discussed();
    const open = saveDecision(r, KEY, {
      question: "Tabs?",
      state: "open",
      source: "discussion",
      options: [],
    });
    expect(open.id).toBe("D2");
    expect(stateOf(loadRecords(r, KEY))).toBe("discussing");
    saveDecision(r, KEY, { ...open, state: "decided", decision: "Spaces" });
    expect(loadDecisions(r, KEY).map((d) => [d.id, d.state])).toEqual([
      ["D1", "decided"],
      ["D2", "decided"],
    ]);
    expect(read(r, "decisions.md")).toContain("Decision: Spaces");
    // Reopened: the decision is cleared, and the objective is discussing again.
    saveDecision(r, KEY, { ...open, state: "open", decision: undefined });
    expect(loadDecisions(r, KEY)[1]).not.toHaveProperty("decision");
    expect(stateOf(loadRecords(r, KEY))).toBe("discussing");
    saveDecision(r, KEY, { ...open, state: "decided", decision: "Spaces" });
    expect(() => saveDecision(r, KEY, { ...open, id: "D9" })).toThrow(
      "Unknown decision D9",
    );
    expect(() => saveDecision(r, KEY, { ...open, state: "decided" })).toThrow(
      "decided without a decision",
    );
  });
  it("keeps proposals and reviews, installs one, and sequences its phases", () => {
    const r = discussed();
    const proposal = saveProposal(r, KEY, draft());
    expect(proposal).toMatchObject({ number: 1, basis: null });
    expect(pendingProposal(r, KEY)).toBe(1);
    expect(stateOf(loadRecords(r, KEY))).toBe("planning");
    saveReview(r, KEY, 1, []);
    expect(loadReview(r, KEY, 1)?.findings).toEqual([]);
    expect(loadReview(r, KEY, 2)).toBeUndefined();
    expect(() => saveReview(r, KEY, 2, [])).toThrow("Corrupt or unreadable");
    const plan = installPlan(r, KEY, 1);
    expect(plan).toMatchObject({ proposal: 1, sequence: 2 });
    expect(loadPlan(r, KEY)).toEqual(plan);
    expect(pendingProposal(r, KEY)).toBeUndefined();
    expect(stateOf(loadRecords(r, KEY))).toBe("ready");
    expect(read(r, "phases.md")).toContain("### P1: Create a");
    expect(() => installPlan(r, KEY, 1)).toThrow("older than installed");
  });
  it("refuses a proposal validated against another plan, or no longer valid", () => {
    const r = discussed();
    saveProposal(r, KEY, draft());
    saveProposal(r, KEY, draft());
    installPlan(r, KEY, 1);
    // Proposal 2 was validated with no plan installed; one is now.
    expect(() => installPlan(r, KEY, 2)).toThrow(
      "validated against another plan",
    );
    saveProposal(r, KEY, draft());
    saveDecision(r, KEY, {
      question: "Tabs?",
      state: "open",
      source: "discussion",
      options: [],
    });
    expect(() => installPlan(r, KEY, 3)).toThrow(
      "Proposal 3 no longer validates:\n- [open-decision] Decision D2 is open: Tabs?",
    );
  });
  it("moves phases through an executor and journals each change", () => {
    const r = discussed();
    saveProposal(r, KEY, draft());
    installPlan(r, KEY, 1);
    updatePhase(r, KEY, "P1", { state: "active", executor: { kind: "loop" } });
    expect(stateOf(loadRecords(r, KEY))).toBe("active");
    expect(read(r, "phases.md")).toContain("● active · loop");
    updatePhase(r, KEY, "P1", { state: "done", commit: SHA });
    updatePhase(r, KEY, "P2", { state: "active", executor: { kind: "loop" } });
    updatePhase(r, KEY, "P2", { state: "blocked", blockedOn: "D1" });
    expect(stateOf(loadRecords(r, KEY))).toBe("blocked");
    expect(() => updatePhase(r, KEY, "P1", { state: "pending" })).toThrow(
      "cannot go from done to pending",
    );
    expect(() => updatePhase(r, KEY, "P9", { state: "pending" })).toThrow(
      "Unknown phase P9",
    );
    expect(
      journalEvents(r, KEY)
        .filter((e) => e.type === "phase")
        .map((e) => e.data),
    ).toEqual([
      { id: "P1", from: "pending", to: "active", executor: { kind: "loop" } },
      { id: "P1", from: "active", to: "done", commit: SHA },
      { id: "P2", from: "pending", to: "active", executor: { kind: "loop" } },
      { id: "P2", from: "active", to: "blocked", blockedOn: "D1" },
    ]);
    expect(read(r, "report.md")).toContain("- P2 Create b: waits on D1");
  });
  it("replans: a dropped id is never given again", () => {
    const r = discussed();
    saveProposal(r, KEY, draft([phase(1), phase(2), phase(3)]));
    installPlan(r, KEY, 1);
    // P3 (never attempted) is dropped.
    const second = saveProposal(r, KEY, draft());
    expect(second.basis).not.toBeNull();
    const plan: InstalledPlan = installPlan(r, KEY, 2);
    expect(plan.phases.map((p) => p.id)).toEqual(["P1", "P2"]);
    expect(plan.sequence).toBe(3);
    const added = addAdHocPhase(r, KEY, {
      title: "Fix the typo",
      goal: "README spells Orca right",
      acceptance: [{ id: "typo", command: "true", args: [], timeout: 1000 }],
    });
    expect(added.id).toBe("P4");
    expect(loadPlan(r, KEY)?.phases.map((p) => p.id)).toEqual([
      "P4",
      "P1",
      "P2",
    ]);
    expect(read(r, "phases.md")).toContain("◌ pending · ad hoc");
    expect(journalEvents(r, KEY).at(-1)).toMatchObject({
      type: "phase-added",
      data: { id: "P4", source: "loop" },
    });
  });
  it("saves the report and renders it, numbering follow-ups stably", () => {
    const r = discussed();
    expect(loadReport(r, KEY).deliverable).toEqual({ state: "verified" });
    const finding = (
      id: string,
      severity: Finding["severity"],
      overrides: Partial<Finding> = {},
    ): Finding => ({
      id,
      severity,
      location: `src/${id}.ts:1`,
      rationale: `Problem ${id}`,
      disposition: "open",
      evidence: "seen",
      ...overrides,
    });
    const line = (unresolved: Finding[]): ReportPhase => ({
      id: "P1",
      executor: { kind: "loop" },
      commit: SHA,
      decisions: [],
      rounds: 1,
      repairs: 0,
      declines: [],
      unresolved,
      checks: [],
    });
    saveReport(r, KEY, {
      ...loadReport(r, KEY),
      phases: [
        line([
          finding("a", "medium"),
          finding("b", "high", { fixLocation: "another-item" }),
          finding("c", "low", { disposition: "accepted" }),
          finding("d", "high"),
          finding("e", "low"),
        ]),
      ],
    });
    let report = loadReport(r, KEY);
    expect(report.followUps.map((f) => [f.id, f.source])).toEqual([
      ["F1", "P1 finding a"],
      ["F2", "P1 finding b"],
      ["F3", "P1 finding e"],
    ]);
    expect(report.followUps[1].text).toBe(
      "high · src/b.ts:1 — Problem b (out of scope: another-item)",
    );
    expect(read(r, "report.md")).toContain("### P1 (loop) bbbbbbb");
    expect(read(r, "report.md")).toContain(
      "- F1: medium · src/a.ts:1 — Problem a (P1 finding a)",
    );
    // A decision citing F2 takes it: it leaves the list, marked taken.
    saveDecision(r, KEY, {
      question: "Fix F2 here?",
      state: "decided",
      source: "discussion",
      options: [],
      decision: "Yes, in a new phase",
    });
    // A deferred one does not.
    saveDecision(r, KEY, {
      question: "F3 now?",
      state: "deferred",
      source: "discussion",
      options: [],
    });
    const markdown = read(r, "report.md");
    expect(markdown).not.toContain("- F2: high");
    expect(markdown).toContain(
      "Taken by a decision:\n- F2, taken by D2: high · src/b.ts:1 — Problem b (out of scope: another-item) (P1 finding b)",
    );
    expect(markdown).toContain("- F3: low");
    // The phase built again: a or e gone, a new finding f. Ids stay, never
    // reused; the taken F2 stays although its finding went.
    saveReport(r, KEY, {
      ...loadReport(r, KEY),
      phases: [line([finding("e", "low"), finding("f", "medium")])],
    });
    report = loadReport(r, KEY);
    expect(report.followUps.map((f) => [f.id, f.source])).toEqual([
      ["F2", "P1 finding b"],
      ["F3", "P1 finding e"],
      ["F4", "P1 finding f"],
    ]);
    expect(report.followUpSequence).toBe(4);
    saveReport(r, KEY, { ...loadReport(r, KEY), phases: [line([])] });
    saveReport(r, KEY, {
      ...loadReport(r, KEY),
      phases: [line([finding("g", "low")])],
    });
    expect(loadReport(r, KEY).followUps.map((f) => f.id)).toEqual(["F2", "F5"]);
    expect(() =>
      saveReport(r, KEY, {
        ...loadReport(r, KEY),
        phases: [{ ...line([]), id: "X" }],
      }),
    ).toThrow("Invalid report");
  });
  it("drops a phase's usage that carries a cost when the report loads, and saves the row without it", () => {
    const r = discussed();
    const row = (id: string, usage: object) => ({
      id,
      executor: { kind: "loop" },
      commit: SHA,
      decisions: [],
      rounds: 1,
      repairs: 0,
      declines: [],
      unresolved: [],
      checks: [],
      usage,
    });
    const tokens = { input: 7, output: 3, cacheRead: 1, cacheWrite: 0 };
    const file = path.join(objectiveDir(r, KEY), "report.json");
    // What a build that still priced its usage left on disk.
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...loadReport(r, KEY),
        phases: [
          row("P1", { ...tokens, cost: 0.5 }),
          row("P2", tokens),
          row("P3", { input: "many" }),
        ],
      }),
    );
    const report = loadReport(r, KEY);
    expect(report.phases.map((p) => [p.id, p.usage])).toEqual([
      ["P1", undefined],
      ["P2", tokens],
      ["P3", undefined],
    ]);
    // The whole objective still loads, so it stays in every listing.
    expect(loadRecords(r, KEY).report.phases).toHaveLength(3);
    saveReport(r, KEY, report);
    expect(fs.readFileSync(file, "utf8")).not.toContain("cost");
    // Anything else wrong with a report is still corruption.
    fs.writeFileSync(file, JSON.stringify({ phases: "none" }));
    expect(() => loadReport(r, KEY)).toThrow(/Corrupt or unreadable artifact/);
  });

  it("only ever lowers the deliverable", () => {
    const r = discussed();
    saveReport(r, KEY, {
      ...loadReport(r, KEY),
      deliverable: {
        state: "unverified",
        phase: "P1",
        commit: SHA,
        why: "committed anyway",
      },
    });
    saveReport(r, KEY, {
      ...loadReport(r, KEY),
      deliverable: { state: "verified" },
    });
    saveReport(r, KEY, {
      ...loadReport(r, KEY),
      deliverable: { state: "unverified", phase: "P2", why: "later" },
    });
    expect(loadReport(r, KEY).deliverable).toEqual({
      state: "unverified",
      phase: "P1",
      commit: SHA,
      why: "committed anyway",
    });
    expect(read(r, "report.md")).toContain(
      "Deliverable `feature/two-files`: unverified — P1 (bbbbbbb) committed anyway",
    );
  });
  it("restores a deliverable lowered only by what final acceptance checks again", () => {
    const r = discussed();
    const carried = {
      state: "unverified" as const,
      phase: "P1",
      commit: SHA,
      why: "committed with check lint red, accepted for the phase",
      restorable: true as const,
    };
    saveReport(r, KEY, { ...loadReport(r, KEY), deliverable: carried });
    // A report saved as verified never restores it; only the named operation.
    saveReport(r, KEY, {
      ...loadReport(r, KEY),
      deliverable: { state: "verified" },
    });
    expect(loadReport(r, KEY).deliverable).toEqual(carried);
    const tip = "c".repeat(40);
    expect(restoreDeliverable(r, KEY, tip).deliverable).toEqual({
      state: "verified",
      restored: { phase: "P1", commit: SHA, why: carried.why, by: tip },
    });
    // Restoring a phase alone cannot manufacture final acceptance.
    expect(read(r, "report.md")).toContain(
      "Deliverable `feature/two-files`: pending",
    );
    // A permanent reason on top of a restorable one stays for good.
    saveReport(r, KEY, { ...loadReport(r, KEY), deliverable: carried });
    saveReport(r, KEY, {
      ...loadReport(r, KEY),
      deliverable: {
        state: "unverified",
        phase: "P2",
        why: "committed anyway",
      },
    });
    const { restorable: _restorable, ...permanent } = carried;
    expect(restoreDeliverable(r, KEY, tip).deliverable).toEqual(permanent);
  });
  it("adds baseline entries, numbered and never reused, journaled and rendered", () => {
    const r = discussed();
    expect(loadBaseline(r, KEY)).toEqual([]);
    expect(read(r, "report.md")).not.toContain("Known red at base");
    const entry = {
      check: "lint",
      description: "gocognit on main.go",
      reason: "Red before the objective started",
      source: "P1 round 1 (check)",
    };
    expect(addBaseline(r, KEY, entry)).toEqual({ id: "B1", ...entry });
    expect(addBaseline(r, KEY, { ...entry, check: "test" }).id).toBe("B2");
    expect(loadRecords(r, KEY).baseline.map((b) => [b.id, b.check])).toEqual([
      ["B1", "lint"],
      ["B2", "test"],
    ]);
    expect(journalEvents(r, KEY).at(-1)).toMatchObject({
      type: "baseline",
      data: { id: "B2", check: "test" },
    });
    expect(read(r, "report.md")).toContain(
      "## Known red at base\n\n- B1 `lint`: gocognit on main.go — Red before the objective started (P1 round 1 (check))",
    );
    expect(() => addBaseline(r, KEY, { ...entry, description: "" })).toThrow(
      "Invalid baseline entry",
    );
    expect(loadBaseline(r, KEY)).toHaveLength(2);
  });
  it("archives and restores, journaling both", () => {
    const r = discussed();
    archiveObjective(r, KEY, {
      outcome: "set-aside",
      at: "2026-11-07T00:00:00Z",
      tip: SHA,
      ref: "refs/orca/archive/two-files",
    });
    expect(stateOf(loadRecords(r, KEY))).toBe("abandoned");
    expect(read(r, "objective.md")).toContain("Archived: set aside");
    archiveObjective(r, KEY, undefined);
    expect(loadObjective(r, KEY).archive).toBeUndefined();
    expect(stateOf(loadRecords(r, KEY))).toBe("discussing");
    expect(
      journalEvents(r, KEY)
        .map((e) => e.type)
        .slice(-2),
    ).toEqual(["archived", "restored"]);
  });
  it("lists only directories holding an objective, and fails closed on corruption", () => {
    const r = discussed();
    fs.mkdirSync(path.join(r.storage, "objectives", "not-a-key"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(r.storage, "objectives", "20261106-130000-empty"));
    expect(objectiveKeys(r)).toEqual([KEY]);
    fs.writeFileSync(path.join(objectiveDir(r, KEY), "decisions.json"), "{}");
    expect(() => loadRecords(r, KEY)).toThrow("Corrupt or unreadable");
    fs.appendFileSync(
      path.join(objectiveDir(r, KEY), "journal.jsonl"),
      '{"version":1,"at":"x","type":"bogus","data":{}}\n',
    );
    expect(() => journalEvents(r, KEY)).toThrow("Corrupt objective event type");
  });
  it("reads a stored proposal back as written", () => {
    const r = discussed();
    saveProposal(r, KEY, draft());
    expect(loadProposal(r, KEY, 1).plan).toEqual(draft());
  });
});

describe("research, investigations and provisioning", () => {
  it("records one research pass and refuses a second", () => {
    const r = discussed();
    expect(loadResearch(r, KEY)).toBeUndefined();
    const research = saveResearch(r, KEY, {
      status: "completed",
      commit: BASE,
      detail: "{}",
      at: "2026-11-06T12:30:00.000Z",
    });
    expect(research).toEqual({
      version: 1,
      at: "2026-11-06T12:30:00.000Z",
      status: "completed",
      commit: BASE,
      detail: "{}",
    });
    expect(loadResearch(r, KEY)).toEqual(research);
    expect(() =>
      saveResearch(r, KEY, { status: "failed", commit: BASE, detail: "x" }),
    ).toThrow("already researched");
    expect(journalEvents(r, KEY).at(-1)).toMatchObject({
      type: "researched",
      data: { status: "completed" },
    });
  });
  it("numbers investigations and reads them back in order", () => {
    const r = discussed();
    expect(loadInvestigations(r, KEY)).toEqual([]);
    const first = saveInvestigation(r, KEY, {
      kind: "research",
      question: "Where?",
      commit: BASE,
      status: "failed",
      error: "boom",
    });
    const second = saveInvestigation(r, KEY, {
      kind: "audit",
      question: "Covered?",
      commit: SHA,
      status: "completed",
      findings: {
        explanation: "Yes",
        evidence: [],
        solutions: [],
        recommendation: "None",
        unknowns: [],
      },
    });
    expect([first.number, second.number]).toEqual([1, 2]);
    expect(loadInvestigations(r, KEY)).toEqual([first, second]);
    expect(journalEvents(r, KEY).at(-1)).toMatchObject({
      type: "investigated",
      data: { number: 2, kind: "audit", status: "completed" },
    });
  });
  it("reads provisioning's last outcome from the journal", () => {
    const r = discussed();
    expect(provisioningOutcome(r, KEY)).toBeUndefined();
    journal(r, KEY, "provisioned", { warning: "Provisioning: FAILED (rc 1)" });
    expect(provisioningOutcome(r, KEY)).toBe("Provisioning: FAILED (rc 1)");
    journal(r, KEY, "provisioned", { warning: null });
    expect(provisioningOutcome(r, KEY)).toBeNull();
  });
});
