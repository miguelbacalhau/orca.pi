import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import { intentDigest } from "../../../src/workflows/orca/objective.ts";
import {
  archiveObjective,
  createObjective,
  endSpike,
  loadDecisions,
  loadObjective,
  saveDecision,
  saveInvestigation,
  saveResearch,
  startSpike,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  decide,
  decisionRow,
  listRevisions,
  numberEntries,
  type ObjectiveWrite,
  objectiveChanges,
  objectiveParameters,
  readSection,
  writeObjective as writeAt,
} from "../../../src/workflows/orca/objective-tools.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";
import { BASE } from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const KEY = "20261106-120000-two-files";
/** A write based on the objective as it stands. */
const writeObjective = (repo: Repository, key: string, write: ObjectiveWrite) =>
  writeAt(repo, key, write, listRevisions(loadObjective(repo, key)));
const objectiveParametersCheck = (value: unknown) =>
  Check(objectiveParameters, value);
/** One spike, started and ended with a yes. */
function spiked(repo: Repository) {
  const { id } = startSpike(repo, KEY, {
    question: "Does it stream?",
    minutes: 5,
    commit: BASE,
  });
  return endSpike(repo, KEY, id, {
    state: "done",
    verdict: "yes",
    answer: "It streams",
    tried: [],
    learned: [],
    limits: [],
    faked: [],
  });
}
function created(): Repository {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-objective-")),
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

describe("numberEntries", () => {
  it("keeps given ids and numbers new entries past every id held or given", () => {
    expect(
      numberEntries("R", 2, [
        { id: "R1", text: "a" },
        { text: "c" },
        { text: "d" },
      ]),
    ).toEqual([
      { id: "R1", text: "a" },
      { id: "R3", text: "c" },
      { id: "R4", text: "d" },
    ]);
    expect(
      numberEntries("C", 0, [{ text: "x" }, { id: "C5", text: "y" }]),
    ).toEqual([
      { id: "C6", text: "x" },
      { id: "C5", text: "y" },
    ]);
  });
});

describe("objectiveChanges", () => {
  it("tells what a write added, changed and removed, and nothing it left", () => {
    const repo = created();
    const first = loadObjective(repo, KEY);
    const many = writeObjective(repo, KEY, {
      outcome: `Two\n files ${"x".repeat(300)}`,
      requirements: ["a", "b", "c", "d"].map((text) => ({ text })),
      nonGoals: ["No UI"],
      design: [{ title: "Lines", text: "One line each" }],
    });
    // One line, by id and without the text, which the spec shows.
    expect(objectiveChanges(first, many)).toBe(
      "Spec · outcome changed · R1, R2, R3, R4 added · G1 added · 1 non-goal added",
    );
    const next = writeObjective(repo, KEY, {
      title: "Three files",
      requirements: [
        { id: "R1", text: "a" },
        { id: "R2", text: "B" },
        { id: "R3", text: "c" },
        { text: "e" },
      ],
      nonGoals: [],
      design: [{ id: "G1", title: "Lines", text: "Two lines each" }],
    });
    expect(objectiveChanges(many, next)).toBe(
      "Spec · title changed · R5 added · R2 changed · R4 removed · G1 changed · 1 non-goal removed",
    );
    expect(objectiveChanges(next, next)).toBe("Spec · nothing changed");
    // Their order is part of the intent that acceptance judges.
    const turned = writeObjective(repo, KEY, {
      requirements: [
        { id: "R2", text: "B" },
        { id: "R1", text: "a" },
        { id: "R3", text: "c" },
        { id: "R5", text: "e" },
      ],
      nonGoals: ["No UI", "No API"],
    });
    expect(objectiveChanges(next, turned)).toBe(
      "Spec · requirements reordered · 2 non-goals added",
    );
    const goals = writeObjective(repo, KEY, { nonGoals: ["No API", "No UI"] });
    expect(objectiveChanges(turned, goals)).toBe("Spec · non-goals reordered");
    // One given twice is taken out once.
    const twice = { ...goals, nonGoals: ["No API", "No UI", "No API"] };
    expect(objectiveChanges(twice, goals)).toBe("Spec · 1 non-goal removed");
    // Evidence alone changes a design point.
    const proven = {
      ...goals,
      design: goals.design.map((point) => ({ ...point, evidence: ["S1"] })),
    };
    expect(objectiveChanges(goals, proven)).toBe("Spec · G1 changed");
  });
});

describe("decisionRow", () => {
  const decision = {
    id: "D7",
    question: "Which line\n ending?",
    source: "discussion",
    options: [],
  };
  it("shows the answer of a decided decision, and the question of any other", () => {
    expect(
      decisionRow({
        ...decision,
        state: "decided",
        decision: "LF,\n never CRLF",
      }),
    ).toBe("D7 decided · LF, never CRLF");
    expect(decisionRow({ ...decision, state: "open" })).toBe(
      "D7 open · Which line ending?",
    );
    expect(
      decisionRow({ ...decision, state: "deferred", decision: "LF" }),
    ).toBe("D7 deferred · Which line ending?");
    const long = decisionRow({
      ...decision,
      state: "decided",
      decision: "x".repeat(400),
    });
    expect(long).toMatch(/^D7 decided · x+…$/);
    expect(long.length).toBeLessThan(180);
  });
});

describe("writeObjective", () => {
  it("replaces the fields given, lists whole, and leaves the others", () => {
    const repo = created();
    writeObjective(repo, KEY, {
      outcome: "Deliver two files",
      requirements: [{ text: "Deliver a.txt" }, { text: "Deliver b.txt" }],
      nonGoals: ["No UI"],
    });
    const next = writeObjective(repo, KEY, {
      requirements: [{ id: "R2", text: "Deliver b.txt" }, { text: "c.txt" }],
      constraints: [{ text: "Nothing else" }],
      design: [{ title: "Lines", text: "One line each" }],
    });
    expect(next).toMatchObject({
      title: "Two files",
      outcome: "Deliver two files",
      requirements: [
        { id: "R2", text: "Deliver b.txt" },
        { id: "R3", text: "c.txt" },
      ],
      nonGoals: ["No UI"],
      constraints: [{ id: "C1", text: "Nothing else" }],
      design: [{ id: "G1", title: "Lines", text: "One line each" }],
    });
    expect(loadObjective(repo, KEY)).toEqual(next);
    // The highest requirement and constraint go, and the next write numbers
    // past them all the same.
    writeObjective(repo, KEY, {
      requirements: [{ id: "R2", text: "Deliver b.txt" }],
      constraints: [],
    });
    expect(
      writeObjective(repo, KEY, {
        requirements: [{ id: "R2", text: "Deliver b.txt" }, { text: "d.txt" }],
        constraints: [{ text: "Another" }],
      }),
    ).toMatchObject({
      requirements: [
        { id: "R2", text: "Deliver b.txt" },
        { id: "R4", text: "d.txt" },
      ],
      constraints: [{ id: "C2", text: "Another" }],
    });
    // A design point keeps its id; a removed id is never given again:
    // not in the write that removes it, and not in any write after.
    expect(
      writeObjective(repo, KEY, {
        design: [{ title: "Order", text: "a.txt first" }],
      }).design,
    ).toEqual([{ id: "G2", title: "Order", text: "a.txt first" }]);
    writeObjective(repo, KEY, {
      design: [
        { id: "G2", title: "Order", text: "a.txt first" },
        { title: "Endings", text: "LF" },
      ],
    });
    // G3 removed, then a point appended: it is G4, never G3 again.
    writeObjective(repo, KEY, {
      design: [{ id: "G2", title: "Order", text: "a.txt first" }],
    });
    expect(
      writeObjective(repo, KEY, {
        design: [
          { id: "G2", title: "Order", text: "a.txt first" },
          { title: "Mode", text: "0644" },
        ],
      }).design.map((g) => g.id),
    ).toEqual(["G2", "G4"]);
    // Cleared, then repopulated: numbering goes on from where it was.
    expect(writeObjective(repo, KEY, { design: [] }).design).toEqual([]);
    expect(
      writeObjective(repo, KEY, {
        design: [
          { title: "Again", text: "x" },
          { title: "More", text: "y" },
        ],
      }).design.map((g) => g.id),
    ).toEqual(["G5", "G6"]);
    expect(() =>
      writeObjective(repo, KEY, {
        design: [{ id: "G1", title: "Lines", text: "One line each" }],
      }),
    ).toThrow("Design id G1 was given before and removed");
    expect(
      objectiveParametersCheck({
        objective: KEY,
        write: { design: [{ id: "D1", title: "x", text: "y" }] },
      }),
    ).toBe(false);
    expect(
      objectiveParametersCheck({
        objective: KEY,
        write: { design: [{ title: "x", text: "y" }] },
      }),
    ).toBe(true);
    expect(
      objectiveParametersCheck({ objective: KEY, write: { direction: ["x"] } }),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(repo.storage, "objectives", KEY, "spec.md"),
        "utf8",
      ),
    ).toContain("R4: d.txt");
  });
  it("refuses an empty write, duplicate ids and an archived objective", () => {
    const repo = created();
    expect(() => writeObjective(repo, KEY, {})).toThrow("Nothing to write");
    expect(() =>
      writeObjective(repo, KEY, {
        requirements: [
          { id: "R1", text: "a" },
          { id: "R1", text: "b" },
        ],
      }),
    ).toThrow();
    archiveObjective(repo, KEY, { outcome: "set-aside", at: "now" });
    expect(() => writeObjective(repo, KEY, { outcome: "x" })).toThrow(
      "archived",
    );
  });
});

describe("readSection", () => {
  it("reads each section from the records", () => {
    const repo = created();
    expect(readSection(repo, KEY, "objective")).toMatchObject({ key: KEY });
    expect(readSection(repo, KEY, "decisions")).toEqual([]);
    expect(readSection(repo, KEY, "phases")).toEqual({
      plan: null,
      proposal: null,
      review: null,
    });
    expect(readSection(repo, KEY, "report")).toMatchObject({
      deliverable: { state: "verified" },
    });
    expect(readSection(repo, KEY, "research")).toBeNull();
    expect(readSection(repo, KEY, "investigations")).toEqual([]);
    saveResearch(repo, KEY, {
      status: "failed",
      commit: BASE,
      detail: "Research unavailable",
    });
    saveInvestigation(repo, KEY, {
      kind: "research",
      question: "Where?",
      commit: BASE,
      status: "failed",
      error: "boom",
    });
    expect(readSection(repo, KEY, "research")).toMatchObject({
      status: "failed",
    });
    expect(readSection(repo, KEY, "investigations")).toMatchObject([
      { number: 1, question: "Where?" },
    ]);
    expect(readSection(repo, KEY, "spikes")).toEqual([]);
    spiked(repo);
    expect(readSection(repo, KEY, "spikes")).toMatchObject([
      { id: "S1", state: "done", verdict: "yes" },
    ]);
  });
  it("completes a spike's end that an interrupted write left partial, once", () => {
    const repo = created();
    const ended = spiked(repo);
    const directory = path.join(repo.storage, "objectives", KEY);
    const journalFile = path.join(directory, "journal.jsonl");
    const lines = fs.readFileSync(journalFile, "utf8").trimEnd().split("\n");
    expect(lines.at(-1)).toContain('"spike-ended"');
    // The record was written; its document and journal entry were not.
    fs.writeFileSync(journalFile, `${lines.slice(0, -1).join("\n")}\n`);
    fs.rmSync(path.join(directory, "spikes", "S1.md"));
    const end = {
      state: "done" as const,
      verdict: "no" as const,
      answer: "Another answer",
      tried: [],
      learned: [],
      limits: [],
      faked: [],
    };
    // The retry keeps the end as recorded and writes what was missing.
    expect(endSpike(repo, KEY, "S1", end)).toEqual(ended);
    expect(
      fs.readFileSync(path.join(directory, "spikes", "S1.md"), "utf8"),
    ).toContain("Verdict: yes");
    endSpike(repo, KEY, "S1", end);
    expect(
      fs
        .readFileSync(journalFile, "utf8")
        .split("\n")
        .filter((line) => line.includes('"spike-ended"')),
    ).toHaveLength(1);
  });
  it("writes a design point's evidence, and refuses a spike the objective does not have", () => {
    const repo = created();
    expect(
      objectiveParametersCheck({
        objective: KEY,
        write: { design: [{ title: "T", text: "x", evidence: ["S1"] }] },
      }),
    ).toBe(true);
    expect(
      objectiveParametersCheck({
        objective: KEY,
        write: { design: [{ title: "T", text: "x", evidence: ["D1"] }] },
      }),
    ).toBe(false);
    const design = [{ title: "Stream", text: "Stream it", evidence: ["S1"] }];
    expect(() => writeObjective(repo, KEY, { design })).toThrow(
      "G1 cites unknown spike S1 as evidence",
    );
    expect(loadObjective(repo, KEY).design).toEqual([]);
    spiked(repo);
    expect(writeObjective(repo, KEY, { design }).design).toEqual([
      { id: "G1", ...design[0] },
    ]);
    expect(
      fs.readFileSync(
        path.join(repo.storage, "objectives", KEY, "spec.md"),
        "utf8",
      ),
    ).toContain("### G1: Stream\n\nStream it\n\nEvidence: S1");
  });
});

describe("decide", () => {
  it("adds the next decision and updates one by id, keeping what is not given", () => {
    const repo = created();
    const open = decide(repo, KEY, {
      question: "Which line ending?",
      state: "open",
      options: ["LF", "CRLF"],
    });
    expect(open).toEqual({
      id: "D1",
      question: "Which line ending?",
      state: "open",
      source: "discussion",
      options: ["LF", "CRLF"],
    });
    const decided = decide(repo, KEY, {
      id: "D1",
      state: "decided",
      decision: "LF",
      why: "The repository uses LF",
    });
    expect(decided).toEqual({
      ...open,
      state: "decided",
      decision: "LF",
      why: "The repository uses LF",
    });
    // Reopened, it carries no decision until one is given again.
    expect(decide(repo, KEY, { id: "D1", state: "open" })).toEqual({
      ...open,
      why: "The repository uses LF",
    });
    expect(
      decide(repo, KEY, {
        question: "Retry budget?",
        state: "deferred",
        source: "R2",
      }).id,
    ).toBe("D2");
    expect(loadDecisions(repo, KEY).map((d) => d.id)).toEqual(["D1", "D2"]);
  });
  it("is Orca's own, with why, until it says something else", () => {
    const repo = created();
    const own = {
      by: "default" as const,
      behavior: false,
      instead: ["Repair"],
    };
    saveDecision(repo, KEY, {
      question: "P1 round 1: red",
      state: "decided",
      source: "P1 round 1 (check)",
      options: [],
      decision: "Carry on",
      why: "By default",
      own,
    });
    expect(
      decide(repo, KEY, { id: "D1", state: "decided", question: "Red?" }),
    ).toMatchObject({ own, why: "By default" });
    const theirs = decide(repo, KEY, {
      id: "D1",
      state: "decided",
      decision: "Fix it",
    });
    expect(theirs).not.toHaveProperty("own");
    expect(theirs).not.toHaveProperty("why");
    // One that was only set aside is the user's once they put it off.
    const { id } = saveDecision(repo, KEY, {
      question: "P2 is blocked",
      state: "open",
      source: "P2 round 1 (stall)",
      options: [],
      own,
    });
    expect(decide(repo, KEY, { id, state: "deferred" })).not.toHaveProperty(
      "own",
    );
  });
  it("takes over how an agent read the spec with any word that the user changes of it", () => {
    const repo = created();
    const own = { by: "agent" as const, behavior: true, instead: [] };
    const read = (question: string) =>
      saveDecision(repo, KEY, {
        question,
        state: "decided",
        source: "P1 (smaller scope)",
        options: [],
        decision: "No",
        why: "The spec names none",
        own,
      });
    const { id } = read("Allow exports?");
    const now = { id, state: "decided" as const };
    expect(decide(repo, KEY, now)).toMatchObject({ own });
    // An empty list is none, as it was.
    expect(decide(repo, KEY, { ...now, evidence: [] })).toMatchObject({ own });
    const theirs = decide(repo, KEY, { ...now, question: "For guests too?" });
    expect(theirs).not.toHaveProperty("own");
    expect(theirs).toMatchObject({ why: "The spec names none" });
    // What was accepted while an agent could settle it is accepted no more.
    const o = loadObjective(repo, KEY);
    const { taken, ...before } = theirs;
    expect(taken).toBe(true);
    expect(intentDigest(o, [theirs])).not.toBe(intentDigest(o, [before]));
    const other = { id: read("Import too?").id, state: "decided" as const };
    expect(
      decide(repo, KEY, { ...other, options: ["No", "Yes"] }),
    ).not.toHaveProperty("own");
  });
  it("keeps a decision's evidence until it is replaced or cleared, and refuses an unknown spike", () => {
    const repo = created();
    expect(() =>
      decide(repo, KEY, {
        question: "Stream?",
        state: "decided",
        decision: "Yes",
        evidence: ["S1"],
      }),
    ).toThrow("D1 cites unknown spike S1 as evidence");
    expect(loadDecisions(repo, KEY)).toEqual([]);
    spiked(repo);
    const decided = decide(repo, KEY, {
      question: "Stream?",
      state: "decided",
      decision: "Yes",
      evidence: ["S1"],
    });
    expect(decided.evidence).toEqual(["S1"]);
    expect(
      decide(repo, KEY, { id: "D1", state: "decided", why: "S1 showed it" })
        .evidence,
    ).toEqual(["S1"]);
    expect(
      fs.readFileSync(
        path.join(repo.storage, "objectives", KEY, "decisions.md"),
        "utf8",
      ),
    ).toContain("Why: S1 showed it\n\nEvidence: S1");
    expect(() =>
      decide(repo, KEY, { id: "D1", state: "decided", evidence: ["S1", "S2"] }),
    ).toThrow("D1 cites unknown spike S2");
    expect(
      "evidence" in
        decide(repo, KEY, { id: "D1", state: "decided", evidence: [] }),
    ).toBe(false);
  });
  it("refuses an unknown id, a new decision without a question, and decided without a decision", () => {
    const repo = created();
    expect(() => decide(repo, KEY, { id: "D9", state: "open" })).toThrow(
      "Unknown decision D9",
    );
    expect(() => decide(repo, KEY, { state: "open" })).toThrow(
      "needs its question",
    );
    expect(() =>
      decide(repo, KEY, { question: "Which?", state: "decided" }),
    ).toThrow("needs its decision");
    expect(loadDecisions(repo, KEY)).toEqual([]);
  });
});
