import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import type { Finding } from "../../../src/workflows/orca/contracts.ts";
import {
  citedDigests,
  type InstalledPlan,
  type ReportPhase,
  staleDesign,
} from "../../../src/workflows/orca/objective.ts";
import {
  addAdHocPhase,
  addBaseline,
  approveAhead,
  approvedAhead,
  archiveObjective,
  assertHolds,
  createObjective,
  installPlan,
  journal,
  journalEvents,
  journalPosition,
  limitBuild,
  limitsOf,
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
  loadSpikes,
  objectiveDir,
  objectiveKeys,
  orderVoided,
  pendingProposal,
  provisioningOutcome,
  readableRecords,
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
  withdrawAhead,
  withRecords,
} from "../../../src/workflows/orca/objective-store.ts";
import { readSection } from "../../../src/workflows/orca/objective-tools.ts";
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
    idea: "Two files, please",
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
      idea: "Two files, please",
      base: { ref: "main", commit: BASE },
      worktree: "/checkout",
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
      "spec.md",
    ]);
    expect(objectiveKeys(r)).toEqual([KEY]);
    expect(stateOf(loadRecords(r, KEY))).toBe("discussing");
    expect(journalEvents(r, KEY).map((e) => e.type)).toEqual(["created"]);
    expect(() =>
      createObjective(r, {
        slug: "two-files",
        title: "Again",
        idea: "Two files, please",
        base: { ref: "main", commit: BASE },
        worktree: "/checkout",
        now: NOW,
      }),
    ).toThrow("already exists");
    expect(() => objectiveDir(r, "../escape")).toThrow("Invalid objective key");
  });
  it("writes the discussion's content but never the identity", () => {
    const r = discussed();
    const updated = updateObjective(r, KEY, {
      design: [{ id: "G1", title: "Size", text: "Keep it small" }],
      // Not content: ignored.
      ...({ slug: "other", branch: "x" } as object),
    });
    expect(updated).toMatchObject({
      slug: "two-files",
      branch: "feature/two-files",
    });
    expect(loadObjective(r, KEY).design).toEqual([
      { id: "G1", title: "Size", text: "Keep it small" },
    ]);
    expect(read(r, "spec.md")).toContain("### G1: Size\n\nKeep it small");
    // The idea is kept as given, apart from the spec.
    expect(loadObjective(r, KEY).idea).toBe("Two files, please");
    expect(read(r, "objective.md")).toContain("## Idea\n\nTwo files, please");
    expect(read(r, "objective.md")).not.toContain("Keep it small");
    expect(() =>
      updateObjective(r, KEY, { ...({ idea: "Another" } as object) }),
    ).not.toThrow();
    expect(loadObjective(r, KEY).idea).toBe("Two files, please");
    expect(() =>
      updateObjective(r, KEY, {
        design: [
          { id: "G1", title: "a", text: "a" },
          { id: "G1", title: "b", text: "b" },
        ],
      }),
    ).toThrow("Duplicate design ids");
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
      "Proposal 3 no longer keeps the rules of a plan:\n- Decision D2 is open: Tabs?",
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
  it("records each phase's design digests when a plan is installed or a phase added, and a done phase keeps its own", () => {
    const r = discussed();
    const design = () => loadObjective(r, KEY).design;
    updateObjective(r, KEY, {
      design: [{ id: "G1", title: "Own name", text: "Each names itself" }],
    });
    const cites = { design: ["G1"] };
    saveProposal(r, KEY, draft([phase(1, cites), phase(2, cites)]));
    const first = installPlan(r, KEY, 1);
    const planned = citedDigests(cites, design());
    expect(first.designDigests).toEqual({ P1: planned, P2: planned });
    expect(staleDesign(first, design())).toEqual([]);
    updatePhase(r, KEY, "P1", { state: "active", executor: { kind: "loop" } });
    const done = updatePhase(r, KEY, "P1", { state: "done", commit: SHA });
    // The point changes: P2, still to build, was planned for the old text.
    updateObjective(r, KEY, {
      design: [{ id: "G1", title: "Own name", text: "Each names its path" }],
    });
    expect(staleDesign(loadPlan(r, KEY) as InstalledPlan, design())).toEqual([
      { phase: "P2", changed: ["G1"], removed: [] },
    ]);
    const added = addAdHocPhase(r, KEY, {
      title: "Fix the typo",
      goal: "README spells Orca right",
      design: ["G1"],
      acceptance: [{ id: "typo", command: "true", args: [], timeout: 1000 }],
    });
    const now = citedDigests(cites, design());
    expect(loadPlan(r, KEY)?.designDigests).toEqual({
      P1: planned,
      P2: planned,
      [added.id]: now,
    });
    // Replanning acknowledges the change for what is still to build; what
    // is done keeps the digests it was built under, and a dropped phase's go.
    saveProposal(r, KEY, draft([done, phase(2, cites)]));
    const second = installPlan(r, KEY, 2);
    expect(second.designDigests).toEqual({ P1: planned, P2: now });
    expect(staleDesign(second, design())).toEqual([]);
  });
  it("serializes the objective's writers with whoever reads and then acts, across processes", () => {
    const r = discussed();
    // Reentrant: a section's own writes go through.
    const outcome = withRecords(r, KEY, () => {
      const before = loadObjective(r, KEY).outcome;
      updateObjective(r, KEY, { outcome: `${before}, signed` });
      return withRecords(r, KEY, () => loadObjective(r, KEY).outcome);
    });
    expect(outcome).toBe("Deliver two independent files, signed");
    // Released, error or not.
    expect(() =>
      withRecords(r, KEY, () => {
        throw new Error("no");
      }),
    ).toThrow("no");
    expect(fs.existsSync(path.join(objectiveDir(r, KEY), "records"))).toBe(
      false,
    );
    // Held by another session: a writer waits, then says who is in the way.
    const other = acquireOwnership(path.join(objectiveDir(r, KEY), "records"));
    try {
      expect(() => withRecords(r, KEY, () => 1, 60)).toThrow(
        `Objective ${KEY} is being written by another session. Try again.`,
      );
    } finally {
      other.release();
    }
    expect(withRecords(r, KEY, () => 1)).toBe(1);
    // No such objective: what is read says so, and no directory appears.
    expect(() =>
      withRecords(r, "20260101-000000-none", () =>
        loadObjective(r, "20260101-000000-none"),
      ),
    ).toThrow();
    expect(fs.existsSync(objectiveDir(r, "20260101-000000-none"))).toBe(false);
  });
  it("loses no write and gives no id twice when processes write at once", async () => {
    const r = discussed();
    const start = path.join(r.root, "start");
    const store = JSON.stringify(
      path.resolve("src/workflows/orca/objective-store.ts"),
    );
    const writer = (name: string) => {
      const ready = path.join(r.root, `ready-${name}`);
      const child = spawn(
        "bun",
        [
          "-e",
          `import * as fs from "node:fs";
          import { loadObjective, saveDecision, startSpike, updateObjective, withRecords } from ${store};
          const repo = ${JSON.stringify(r)};
          const key = ${JSON.stringify(KEY)};
          fs.writeFileSync(${JSON.stringify(ready)}, "");
          for (let i = 0; i < 15000 && !fs.existsSync(${JSON.stringify(start)}); i++) await new Promise((r) => setTimeout(r, 2));
          // Never without the others: that would be no contention.
          if (!fs.existsSync(${JSON.stringify(start)})) process.exit(9);
          for (let i = 0; i < 4; i++) {
            saveDecision(repo, key, { question: "${name}" + i, state: "open", source: "discussion", options: [] });
            startSpike(repo, key, { question: "${name}" + i, minutes: 1, commit: ${JSON.stringify(BASE)} });
            // Read, then act on what was read.
            withRecords(repo, key, () => {
              const { nonGoals } = loadObjective(repo, key);
              updateObjective(repo, key, { nonGoals: [...nonGoals, "${name}" + i] });
            });
          }`,
        ],
        { stdio: "ignore" },
      );
      cleanups.unshift(() => child.kill("SIGKILL"));
      return {
        ready,
        done: new Promise<number | string | null>((resolve, reject) => {
          child.on("error", reject);
          child.on("close", (code, signal) => resolve(signal ?? code));
        }),
      };
    };
    const names = ["a", "b", "c"];
    const writers = names.map(writer);
    await vi.waitFor(() =>
      expect(writers.every((w) => fs.existsSync(w.ready))).toBe(true),
    );
    fs.writeFileSync(start, "");
    expect(await Promise.all(writers.map((w) => w.done))).toEqual([0, 0, 0]);
    const written = names.flatMap((n) => [0, 1, 2, 3].map((i) => `${n}${i}`));
    const decisions = loadDecisions(r, KEY).slice(1);
    expect(decisions.map((d) => d.question).sort()).toEqual(written);
    expect(decisions.map((d) => d.id)).toEqual(
      written.map((_, i) => `D${i + 2}`),
    );
    const spikes = loadSpikes(r, KEY);
    expect(spikes.map((s) => s.question).sort()).toEqual(written);
    expect(spikes.map((s) => s.id)).toEqual(written.map((_, i) => `S${i + 1}`));
    expect([...loadObjective(r, KEY).nonGoals].sort()).toEqual(written);
    // Every event whole, one for each write.
    const ids = (type: string) =>
      journalEvents(r, KEY)
        .filter((e) => e.type === type)
        .map((e) => (e.data as { id: string }).id);
    expect(ids("decision")).toEqual(loadDecisions(r, KEY).map((d) => d.id));
    expect(ids("spike-started")).toEqual(spikes.map((s) => s.id));
    // The fixture's own, then one for each read and write.
    expect(ids("updated")).toHaveLength(13);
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
      design: [],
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
  it("installs a plan that drops a done phase, whose follow-ups go with it", () => {
    const r = discussed();
    saveProposal(r, KEY, draft());
    installPlan(r, KEY, 1);
    updatePhase(r, KEY, "P1", { state: "active", executor: { kind: "loop" } });
    const done = updatePhase(r, KEY, "P1", { state: "done", commit: SHA });
    const left: ReportPhase = {
      id: "P1",
      executor: { kind: "loop" },
      commit: SHA,
      decisions: [],
      rounds: 1,
      repairs: 0,
      declines: [],
      unresolved: [
        {
          id: "a",
          severity: "low",
          location: "a.ts",
          rationale: "Nit",
          disposition: "open",
          evidence: "seen",
        },
      ],
      checks: [],
    };
    saveReport(r, KEY, { ...loadReport(r, KEY), phases: [left] });
    expect(loadReport(r, KEY).followUps).toHaveLength(1);
    const { id: dropped } = saveDecision(r, KEY, {
      question: "Keep a?",
      state: "decided",
      source: "discussion",
      options: [],
      decision: "No, drop what P1 did",
    });
    const both = phase(2, { requirements: ["R1", "R2"] });
    const { number } = saveProposal(
      r,
      KEY,
      draft([{ ...done, dropped }, both]),
    );
    // The decision is looked at again as it is installed, and never after.
    const input = {
      id: dropped,
      question: "Keep a?",
      source: "discussion",
      options: [],
    };
    saveDecision(r, KEY, { ...input, state: "deferred" });
    expect(() => installPlan(r, KEY, number)).toThrow(
      `P1 cannot be dropped by ${dropped}, which is deferred`,
    );
    saveDecision(r, KEY, { ...input, state: "decided", decision: "Drop P1" });
    installPlan(r, KEY, number);
    expect(loadReport(r, KEY)).toMatchObject({
      phases: [left],
      followUps: [],
      followUpSequence: 1,
    });
    expect(read(r, "phases.md")).toContain(`– dropped by ${dropped}`);
    expect(read(r, "report.md")).toContain(`· dropped by ${dropped}`);
    // A model that reads the report is told, and the record has it not.
    expect(readSection(r, KEY, "report")).toMatchObject({
      phases: [{ ...left, dropped }],
    });
    expect(loadReport(r, KEY).phases).toEqual([left]);
    saveDecision(r, KEY, { ...input, state: "deferred" });
    expect(loadPlan(r, KEY)?.phases[0]).toEqual({ ...done, dropped });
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
  it("refuses a report whose usage is not tokens only: nothing is dropped to make it read", () => {
    const r = discussed();
    const row = (usage: object) => ({
      id: "P1",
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
    const report = loadReport(r, KEY);
    const write = (usage: object) =>
      fs.writeFileSync(
        file,
        JSON.stringify({ ...report, phases: [row(usage)] }),
      );
    write(tokens);
    expect(loadReport(r, KEY).phases[0].usage).toEqual(tokens);
    // What a build that still priced its usage wrote.
    for (const usage of [{ ...tokens, cost: 0.5 }, { input: "many" }]) {
      write(usage);
      expect(() => loadReport(r, KEY)).toThrow(
        /Corrupt or unreadable artifact/,
      );
      expect(() => loadRecords(r, KEY)).toThrow(/Corrupt or unreadable/);
      expect(() => saveReport(r, KEY, report)).toThrow(/Corrupt or unreadable/);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).phases[0].usage).toEqual(
        usage,
      );
    }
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
      "Deliverable `feature/two-files`: not verified: 1 finding left open",
    );
    // It goes up by one way alone: found gone in what a phase passed over.
    expect(restoreDeliverable(r, KEY, SHA).deliverable.state).toBe(
      "unverified",
    );
    expect(restoreDeliverable(r, KEY, SHA, true).deliverable.state).toBe(
      "verified",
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
    // Another reason takes the place of a restorable one.
    saveReport(r, KEY, { ...loadReport(r, KEY), deliverable: carried });
    const permanent = {
      state: "unverified" as const,
      phase: "P2",
      why: "committed anyway",
    };
    saveReport(r, KEY, { ...loadReport(r, KEY), deliverable: permanent });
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
      '{"version":5,"at":"x","type":"bogus","data":{}}\n',
    );
    expect(() => journalEvents(r, KEY)).toThrow("Corrupt objective event type");
  });
  it("refuses a record of another version by name, and the old shape under this one", () => {
    const r = discussed();
    const objectiveFile = path.join(objectiveDir(r, KEY), "objective.json");
    const {
      idea: _idea,
      design: _design,
      designSequence: _sequence,
      ...rest
    } = loadObjective(r, KEY);
    // What an earlier Orca wrote: version 1, a direction, no idea or design.
    const old = { ...rest, version: 1, direction: ["Keep it small"] };
    fs.writeFileSync(objectiveFile, JSON.stringify(old));
    expect(() => loadObjective(r, KEY)).toThrow(
      /objective\.json is a version 1 record; this Orca reads version 5 only and does not migrate/,
    );
    expect(() => loadRecords(r, KEY)).toThrow("version 1 record");
    expect(() => updateObjective(r, KEY, { outcome: "x" })).toThrow(
      "version 1 record",
    );
    // Nothing reads the old shape leniently, whatever version it claims.
    fs.writeFileSync(objectiveFile, JSON.stringify({ ...old, version: 5 }));
    expect(() => loadObjective(r, KEY)).toThrow("Corrupt or unreadable");
    // Version 4 kept no sequence for requirements and constraints: refused
    // by its version, and never read with one made up.
    const fresh = discussed(repo());
    const freshFile = path.join(objectiveDir(fresh, KEY), "objective.json");
    const {
      requirementSequence: _requirements,
      constraintSequence: _constraints,
      ...four
    } = loadObjective(fresh, KEY);
    fs.writeFileSync(freshFile, JSON.stringify({ ...four, version: 4 }));
    expect(() => loadObjective(fresh, KEY)).toThrow("version 4 record");
    fs.writeFileSync(freshFile, JSON.stringify(four));
    expect(() => loadObjective(fresh, KEY)).toThrow("Corrupt or unreadable");
    // A design id, once given, is never given again, even after it is gone.
    const g = discussed(repo());
    expect(loadObjective(g, KEY).designSequence).toBe(0);
    updateObjective(g, KEY, {
      design: [
        { id: "G1", title: "a", text: "a" },
        { id: "G4", title: "b", text: "b" },
      ],
    });
    expect(loadObjective(g, KEY).designSequence).toBe(4);
    updateObjective(g, KEY, { design: [{ id: "G1", title: "a", text: "a2" }] });
    expect(loadObjective(g, KEY)).toMatchObject({
      design: [{ id: "G1", title: "a", text: "a2" }],
      designSequence: 4,
    });
    for (const id of ["G4", "G2"])
      expect(() =>
        updateObjective(g, KEY, { design: [{ id, title: "c", text: "c" }] }),
      ).toThrow(`Design id ${id} was given before and removed`);
    updateObjective(g, KEY, { outcome: "Unrelated" });
    expect(loadObjective(g, KEY).designSequence).toBe(4);
    // Nor is a requirement's or a constraint's.
    updateObjective(g, KEY, {
      requirements: [{ id: "R1", text: "Deliver a.txt" }],
      constraints: [],
    });
    expect(loadObjective(g, KEY)).toMatchObject({
      requirementSequence: 2,
      constraintSequence: 1,
    });
    expect(() =>
      updateObjective(g, KEY, { requirements: [{ id: "R2", text: "c" }] }),
    ).toThrow("Requirement id R2 was given before and removed");
    expect(() =>
      updateObjective(g, KEY, { constraints: [{ id: "C1", text: "c" }] }),
    ).toThrow("Constraint id C1 was given before and removed");
    const objectiveJson = path.join(objectiveDir(g, KEY), "objective.json");
    fs.writeFileSync(
      objectiveJson,
      JSON.stringify({ ...loadObjective(g, KEY), designSequence: 0 }),
    );
    expect(() => loadObjective(g, KEY)).toThrow(
      "G1 is past the objective's design sequence",
    );
    fs.writeFileSync(
      objectiveJson,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(objectiveJson, "utf8")),
        designSequence: 4,
        requirementSequence: 0,
      }),
    );
    expect(() => loadObjective(g, KEY)).toThrow(
      "R1 is past the objective's requirement sequence",
    );
    // A write whose records cannot all be read changes nothing: no record
    // is written and no event journaled before the refusal.
    const w = discussed(repo());
    const contents = (name: string) =>
      fs.readFileSync(path.join(objectiveDir(w, KEY), name), "utf8");
    for (const name of ["report.json", "decisions.json"]) {
      const target = path.join(objectiveDir(w, KEY), name);
      const record = JSON.parse(contents(name));
      fs.writeFileSync(target, JSON.stringify({ ...record, version: 1 }));
      const [objectiveWas, journalWas, decisionsWas] = [
        contents("objective.json"),
        contents("journal.jsonl"),
        contents("decisions.json"),
      ];
      for (const attempt of [
        () => updateObjective(w, KEY, { outcome: "Changed" }),
        () =>
          saveDecision(w, KEY, {
            question: "Another?",
            state: "open",
            source: "discussion",
            options: [],
          }),
        () => archiveObjective(w, KEY, { outcome: "set-aside", at: "now" }),
      ])
        expect(attempt).toThrow("version 1 record");
      expect(contents("objective.json")).toBe(objectiveWas);
      expect(contents("journal.jsonl")).toBe(journalWas);
      expect(contents("decisions.json")).toBe(decisionsWas);
      fs.writeFileSync(target, JSON.stringify(record));
    }
    const journalFile = path.join(objectiveDir(w, KEY), "journal.jsonl");
    const journalWas = contents("journal.jsonl");
    fs.appendFileSync(
      journalFile,
      '{"version":1,"at":"x","type":"updated","data":{}}\n',
    );
    const objectiveWas = contents("objective.json");
    expect(() => updateObjective(w, KEY, { outcome: "Changed" })).toThrow(
      "version 1 record",
    );
    expect(contents("objective.json")).toBe(objectiveWas);
    expect(contents("journal.jsonl")).toBe(
      `${journalWas}{"version":1,"at":"x","type":"updated","data":{}}\n`,
    );
    // The preflight reads what no document shows too: a pending proposal.
    const p = discussed(repo());
    saveProposal(p, KEY, draft());
    const proposalFile = path.join(
      objectiveDir(p, KEY),
      "plan",
      "proposed-1.json",
    );
    fs.writeFileSync(
      proposalFile,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(proposalFile, "utf8")),
        version: 1,
      }),
    );
    const untouched = fs.readFileSync(
      path.join(objectiveDir(p, KEY), "objective.json"),
      "utf8",
    );
    expect(() => updateObjective(p, KEY, { outcome: "Changed" })).toThrow(
      "proposed-1.json is a version 1 record",
    );
    expect(() => readableRecords(p, KEY)).toThrow("version 1 record");
    // Every proposal and review is read, an installed or superseded one too.
    fs.rmSync(proposalFile);
    saveProposal(p, KEY, draft());
    installPlan(p, KEY, 1);
    saveProposal(p, KEY, draft());
    expect(() => readableRecords(p, KEY)).not.toThrow();
    for (const [name, record] of [
      ["proposed-1.json", loadProposal(p, KEY, 1)],
      [
        "review-1.json",
        { version: 5, number: 1, createdAt: "x", findings: [] },
      ],
    ] as const) {
      const target = path.join(objectiveDir(p, KEY), "plan", name);
      fs.writeFileSync(target, JSON.stringify({ ...record, version: 1 }));
      expect(() => readableRecords(p, KEY)).toThrow(
        `${name} is a version 1 record`,
      );
      fs.writeFileSync(target, JSON.stringify(record));
    }
    expect(
      fs.readFileSync(
        path.join(objectiveDir(p, KEY), "objective.json"),
        "utf8",
      ),
    ).toBe(untouched);
    // Research, investigations and plan reviews are held to it as well:
    // none is written, and nothing is appended to a journal it cannot read.
    const j = discussed(repo());
    saveProposal(j, KEY, draft());
    const jJournal = path.join(objectiveDir(j, KEY), "journal.jsonl");
    fs.appendFileSync(
      jJournal,
      '{"version":1,"at":"x","type":"updated","data":{}}\n',
    );
    const jWas = fs.readFileSync(jJournal, "utf8");
    for (const attempt of [
      () =>
        saveResearch(j, KEY, { status: "failed", commit: BASE, detail: "x" }),
      () =>
        saveInvestigation(j, KEY, {
          kind: "research",
          question: "Why?",
          commit: BASE,
          status: "failed",
          error: "x",
        }),
      () => saveReview(j, KEY, 1, []),
    ])
      expect(attempt).toThrow("version 1 record");
    expect(fs.readFileSync(jJournal, "utf8")).toBe(jWas);
    expect(
      fs.existsSync(path.join(objectiveDir(j, KEY), "research.json")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(objectiveDir(j, KEY), "investigations")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(objectiveDir(j, KEY), "plan", "review-1.json")),
    ).toBe(false);
    // Every record is held to the version, the journal and report included.
    const r2 = discussed(repo());
    for (const name of ["decisions.json", "report.json"]) {
      const target = path.join(objectiveDir(r2, KEY), name);
      const record = JSON.parse(fs.readFileSync(target, "utf8"));
      fs.writeFileSync(target, JSON.stringify({ ...record, version: 1 }));
      expect(() => loadRecords(r2, KEY)).toThrow("version 1 record");
      fs.writeFileSync(target, JSON.stringify(record));
    }
    fs.appendFileSync(
      path.join(objectiveDir(r2, KEY), "journal.jsonl"),
      '{"version":1,"at":"x","type":"updated","data":{}}\n',
    );
    expect(() => journalEvents(r2, KEY)).toThrow("version 1 record");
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
      version: 5,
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
  /** What the user orders now, in `message`. */
  const says = (r: Repository, message: string, words = message) => ({
    words,
    message,
    at: journalPosition(r, KEY),
  });
  /** Installs a plan on the approval of `message`, as `installApproved` does. */
  const takes = (r: Repository, message: string) => {
    const { number } = saveProposal(r, KEY, draft());
    const question = `q${number}`;
    journal(r, KEY, "plan-presented", {
      question,
      proposal: number,
      digest: "d",
      identity: "i",
    });
    journal(r, KEY, "plan-answered", { question, words: "go", message });
    installPlan(r, KEY, number);
  };
  it("keeps an approval in advance until a plan is installed or it is taken back, the last one alone", () => {
    const r = discussed();
    expect(approvedAhead(r, KEY)).toBeUndefined();
    expect(withdrawAhead(r, KEY)).toBe(false);
    approveAhead(r, KEY, says(r, "m1", "plan and build"));
    const upTo = { ...says(r, "m2", "up to P1"), until: "P1" };
    expect(approveAhead(r, KEY, upTo)).toMatchObject({ limits: ["P1"] });
    // Neither a plan, nor feedback on it, nor one that went out of date uses it up.
    saveProposal(r, KEY, draft());
    journal(r, KEY, "proposal-feedback", { number: 1, feedback: "Bluer" });
    journal(r, KEY, "planning-ended", { status: "outdated" });
    expect(approvedAhead(r, KEY)).toMatchObject({
      words: "up to P1",
      message: "m2",
      limits: ["P1"],
    });
    expect(loadRecords(r, KEY).ahead).toEqual(approvedAhead(r, KEY));
    installPlan(r, KEY, 1);
    expect(approvedAhead(r, KEY)).toBeUndefined();
    approveAhead(r, KEY, says(r, "m3", "the next one too"));
    expect(withdrawAhead(r, KEY)).toBe(true);
    expect(approvedAhead(r, KEY)).toBeUndefined();
    expect(loadRecords(r, KEY)).not.toHaveProperty("ahead");
  });
  it("takes back all that was ordered before, whatever a clock says and also where it is recorded only later", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    try {
      const r = discussed();
      const early = says(r, "m1");
      // Nothing stood yet: an order was still on its way.
      expect(withdrawAhead(r, KEY)).toBe(false);
      expect(() => approveAhead(r, KEY, early)).toThrow(
        "took their approval back",
      );
      expect(orderVoided(r, KEY, early, true)).toBe("taken back");
      // In the same millisecond, and with the clock set back after it.
      const late = says(r, "m2");
      expect(orderVoided(r, KEY, late, true)).toBeUndefined();
      approveAhead(r, KEY, late);
      vi.setSystemTime(970_000);
      expect(withdrawAhead(r, KEY)).toBe(true);
      expect(approvedAhead(r, KEY)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
  it("lets one message stop what runs and approve what comes, in that order alone", () => {
    const r = discussed();
    const order = says(r, "m1", "stop that, and build this");
    withdrawAhead(r, KEY, "m1");
    approveAhead(r, KEY, order);
    expect(approvedAhead(r, KEY)).toMatchObject({ message: "m1" });
    withdrawAhead(r, KEY, "m1");
    expect(approvedAhead(r, KEY)).toBeUndefined();
    expect(() => approveAhead(r, KEY, says(r, "m1"))).toThrow(
      "took their approval back",
    );
  });
  it("grants once by one message: said again it changes nothing, and lifts no phase to stop after", () => {
    const r = discussed();
    const order = says(r, "m1");
    approveAhead(r, KEY, { ...order, until: "P1" });
    expect(approveAhead(r, KEY, order)).toMatchObject({ limits: ["P1"] });
    expect(limitsOf(r, KEY, says(r, "m1"))).toEqual(["P1"]);
    // Which of two comes first is the plan's to say, once there is one.
    const further = { ...says(r, "m1"), until: "P2" };
    expect(limitsOf(r, KEY, further)).toEqual(["P1", "P2"]);
    expect(approveAhead(r, KEY, further)).toMatchObject({
      limits: ["P1", "P2"],
    });
    takes(r, "m1");
    // The plan it had installed may still be built, once, and no other one.
    const late = says(r, "m1");
    expect(orderVoided(r, KEY, late, true)).toBeUndefined();
    expect(orderVoided(r, KEY, late)).toBe("answered");
    expect(() => approveAhead(r, KEY, late)).toThrow("approved a plan already");
    journal(r, KEY, "executor-started", {
      executor: { kind: "loop" },
      phases: [],
    });
    expect(orderVoided(r, KEY, late, true)).toBe("answered");
  });
  it("keeps the phases of both where two orders meet, until a later message lifts them", () => {
    const r = discussed();
    const upTo = (message: string, until: string) => ({
      ...says(r, message),
      until,
    });
    // Sent before the other one was recorded: which was last nobody knows.
    const narrow = upTo("m1", "P2");
    const wide = says(r, "m2");
    approveAhead(r, KEY, wide);
    expect(approveAhead(r, KEY, narrow)).toMatchObject({ limits: ["P2"] });
    expect(() => approveAhead(r, KEY, wide)).toThrow("approved a plan already");
    expect(approvedAhead(r, KEY)).toMatchObject({ message: "m1" });
    // A number says nothing of the order that the next plan has them in.
    expect(approveAhead(r, KEY, { ...wide, until: "P10" })).toMatchObject({
      message: "m2",
      limits: ["P2", "P10"],
    });
    // Sent after both: it lifts the phases, and the older ones are over.
    approveAhead(r, KEY, says(r, "m3"));
    expect(approvedAhead(r, KEY)).toMatchObject({ message: "m3", limits: [] });
    for (const again of [narrow, { ...wide, until: "P1" }])
      expect(() => approveAhead(r, KEY, again)).toThrow(
        "approved a plan already",
      );
    // What is installed may still be built up to a phase, until a build began.
    const late = upTo("m4", "P1");
    takes(r, "m3");
    expect(() => assertHolds(r, KEY, late, true)).not.toThrow();
    expect(orderVoided(r, KEY, { ...late, until: undefined }, true)).toBe(
      "answered",
    );
    expect(orderVoided(r, KEY, late)).toBe("answered");
    journal(r, KEY, "executor-started", {
      executor: { kind: "loop" },
      phases: [],
    });
    expect(orderVoided(r, KEY, late, true)).toBe("answered");
  });
  it("keeps the phase a build was to stop after for whatever that message starts again", () => {
    const r = discussed();
    const order = says(r, "m1");
    expect(limitBuild(r, KEY, order)).toEqual([]);
    const before = journalPosition(r, KEY);
    expect(limitBuild(r, KEY, { ...order, until: "P2" })).toEqual(["P2"]);
    expect(limitBuild(r, KEY, { ...order, until: "P2" })).toEqual(["P2"]);
    // Written once, and it approves nothing.
    expect(journalPosition(r, KEY)).toBe(before + 1);
    expect(approvedAhead(r, KEY)).toBeUndefined();
    expect(orderVoided(r, KEY, order)).toBeUndefined();
    expect(limitBuild(r, KEY, says(r, "m1"))).toEqual(["P2"]);
    // One that was on its way meanwhile is held by it, a later one is not.
    expect(limitsOf(r, KEY, { message: "m2", at: before })).toEqual(["P2"]);
    expect(limitsOf(r, KEY, says(r, "m3"))).toEqual([]);
  });
  it("takes a phase to stop after from a message that approved without one", () => {
    const r = discussed();
    const order = says(r, "m1");
    approveAhead(r, KEY, order);
    expect(approveAhead(r, KEY, { ...order, until: "P2" })).toMatchObject({
      limits: ["P2"],
    });
    expect(approveAhead(r, KEY, order)).toMatchObject({ limits: ["P2"] });
  });
  it("lets an older word replace no later one, nor start what that one built", () => {
    const r = discussed();
    const older = says(r, "m1");
    approveAhead(r, KEY, { ...says(r, "m2", "later"), until: "P1" });
    expect(() => approveAhead(r, KEY, older)).toThrow(
      "approved a plan already",
    );
    expect(approvedAhead(r, KEY)).toMatchObject({ words: "later" });
    expect(orderVoided(r, KEY, older, true)).toBe("answered");
    takes(r, "m2");
    expect(orderVoided(r, KEY, older, true)).toBe("answered");
    // What they say now is of the plan as it is.
    expect(orderVoided(r, KEY, says(r, "m3"), true)).toBeUndefined();
  });
  it("uses no order up for an approval of which nothing came", () => {
    const r = discussed();
    const order = says(r, "m1", "build plan one");
    journal(r, KEY, "plan-answered", {
      question: "q1",
      words: order.words,
      message: "m1",
    });
    journal(r, KEY, "plan-outdated", { question: "q1" });
    approveAhead(r, KEY, order);
    expect(approvedAhead(r, KEY)).toMatchObject({ message: "m1" });
  });
  it("counts an approval as used by the installed plan, also when the journal was cut off before it said so", () => {
    const r = discussed();
    approveAhead(r, KEY, says(r, "m1", "go when ready"));
    saveProposal(r, KEY, draft());
    journal(r, KEY, "plan-presented", {
      question: "q1",
      proposal: 1,
      digest: "d",
      identity: "i",
    });
    journal(r, KEY, "plan-answered", {
      question: "q1",
      words: "go when ready",
      message: "m1",
    });
    // Refused for something that passes: it stands.
    expect(approvedAhead(r, KEY)).toBeDefined();
    installPlan(r, KEY, 1);
    const file = path.join(objectiveDir(r, KEY), "journal.jsonl");
    const kept = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => !line.includes('"plan-installed"'));
    fs.writeFileSync(file, kept.join("\n"));
    expect(approvedAhead(r, KEY)).toBeUndefined();
    expect(loadRecords(r, KEY)).not.toHaveProperty("ahead");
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
