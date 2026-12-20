import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import {
  archiveObjective,
  createObjective,
  loadDecisions,
  loadObjective,
  saveInvestigation,
  saveResearch,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  decide,
  numberEntries,
  objectiveParameters,
  readSection,
  writeObjective,
} from "../../../src/workflows/orca/objective-tools.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";
import { BASE } from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const KEY = "20261106-120000-two-files";
const objectiveParametersCheck = (value: unknown) =>
  Check(objectiveParameters, value);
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
      numberEntries(
        "R",
        [
          { id: "R1", text: "a" },
          { id: "R2", text: "b" },
        ],
        [{ id: "R1", text: "a" }, { text: "c" }, { text: "d" }],
      ),
    ).toEqual([
      { id: "R1", text: "a" },
      { id: "R3", text: "c" },
      { id: "R4", text: "d" },
    ]);
    expect(
      numberEntries("C", [], [{ text: "x" }, { id: "C5", text: "y" }]),
    ).toEqual([
      { id: "C6", text: "x" },
      { id: "C5", text: "y" },
    ]);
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
    ).toContain("R3: c.txt");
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
