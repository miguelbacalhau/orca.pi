import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExecutionScope } from "../../../src/core/execution/api.ts";
import { intentDigest } from "../../../src/workflows/orca/objective.ts";
import {
  createObjectiveWorktree,
  deriveState,
  findObjective,
  mergedIntoTrunk,
  objectiveAtPath,
  objectiveChoices,
  objectiveDigest,
  objectiveWorktree,
  parseNew,
  provisionObjective,
  slugFromIdea,
} from "../../../src/workflows/orca/objective-session.ts";
import {
  archiveObjective,
  installPlan,
  journalEvents,
  loadRecords,
  objectiveDir,
  provisioningOutcome,
  saveDecision,
  saveProposal,
  settleFinalAcceptance,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import { commitFile, exec, git } from "../../core/worktree/fixture.ts";
import { fixture } from "./fixture.ts";
import { draft, phase } from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
async function setup() {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  return f;
}

const intentOf = (repo: Parameters<typeof loadRecords>[0], key: string) => {
  const records = loadRecords(repo, key);
  return intentDigest(records.objective, records.decisions);
};

describe("slugFromIdea", () => {
  it("keeps the first meaningful words, lowercased and joined", () => {
    expect(slugFromIdea("Add retry backoff to the HTTP client")).toBe(
      "add-retry-backoff-http-client",
    );
    expect(slugFromIdea("  Fix: crash on   empty input!! ")).toBe(
      "fix-crash-empty-input",
    );
    expect(slugFromIdea("Café crème brûlée")).toBe("cafe-creme-brulee");
  });
  it("cuts at a word within 40 characters and falls back when nothing survives", () => {
    const slug = slugFromIdea(
      "internationalization localization accessibility performance",
    );
    expect(slug).toBe("internationalization-localization");
    expect(slug.length).toBeLessThanOrEqual(40);
    expect(slugFromIdea("the and of")).toBe("the-and-of");
    expect(slugFromIdea("日本語")).toBe("objective");
    expect(slugFromIdea("x".repeat(60))).toBe("x".repeat(40));
  });
});

describe("parseNew", () => {
  it("takes --base anywhere, in either spelling, and the rest as the idea", () => {
    expect(parseNew(" Add retry ")).toEqual({ idea: "Add retry" });
    expect(parseNew(" --base develop Add retry")).toEqual({
      idea: "Add retry",
      base: "develop",
    });
    expect(parseNew("Add --base=main retry")).toEqual({
      idea: "Add retry",
      base: "main",
    });
    expect(parseNew("Add retry --base main")).toEqual({
      idea: "Add retry",
      base: "main",
    });
    // Given twice, the last one wins and neither is left in the idea.
    expect(parseNew(" --base main --base develop Add retry")).toEqual({
      idea: "Add retry",
      base: "develop",
    });
    expect(parseNew("Add --base=main --base develop")).toEqual({
      idea: "Add",
      base: "develop",
    });
    expect(() => parseNew("Add --base")).toThrow("--base needs a ref");
    expect(() => parseNew("--base=")).toThrow("--base needs a ref");
    // Not the option: a word that only starts like it.
    expect(parseNew("Add --baseline checks")).toEqual({
      idea: "Add --baseline checks",
    });
  });
  it("keeps the idea as it was typed: repeated spaces, tabs and line breaks", () => {
    expect(parseNew(" Preserve  two spaces")).toEqual({
      idea: "Preserve  two spaces",
    });
    expect(parseNew(" Tabs\tstay\t\there")).toEqual({
      idea: "Tabs\tstay\t\there",
    });
    expect(
      parseNew(" --base develop First line\n\n  - a point\nLast  line\n"),
    ).toEqual({
      idea: "First line\n\n  - a point\nLast  line",
      base: "develop",
    });
    expect(parseNew("First line\n--base=main\nSecond  line")).toEqual({
      idea: "First line\nSecond  line",
      base: "main",
    });
  });
});

describe("createObjectiveWorktree", () => {
  it("creates feature/<slug> from the base in orca-<slug>, then the records", async () => {
    const f = await setup();
    const tip = git(f.bare.main, "rev-parse", "HEAD");
    const objective = await createObjectiveWorktree(exec, f.repo, {
      idea: "Add retry backoff",
      base: "main",
      cwd: f.bare.feature,
    });
    expect(objective).toMatchObject({
      slug: "add-retry-backoff",
      title: "Add retry backoff",
      idea: "Add retry backoff",
      branch: "feature/add-retry-backoff",
      base: { ref: "main", commit: tip },
      worktree: path.join(f.repo.root, "orca-add-retry-backoff"),
      outcome: "",
    });
    expect(git(objective.worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(
      "feature/add-retry-backoff",
    );
    expect(git(objective.worktree, "rev-parse", "HEAD")).toBe(tip);
    expect(loadRecords(f.repo, objective.key).objective).toEqual(objective);
    // The idea is stored as given; only the title is brought to one line.
    const prose = await createObjectiveWorktree(exec, f.repo, {
      idea: "Tidy  the\tlogs\n\n- rotate daily\n- keep  seven",
      base: "main",
      cwd: f.bare.feature,
    });
    expect(prose).toMatchObject({
      idea: "Tidy  the\tlogs\n\n- rotate daily\n- keep  seven",
      title: "Tidy the logs - rotate daily - keep seven",
    });
  });
  it("takes the session's branch when no base is named", async () => {
    const f = await setup();
    const objective = await createObjectiveWorktree(exec, f.repo, {
      idea: "From feature",
      base: null,
      cwd: f.bare.feature,
    });
    expect(objective.base).toEqual({
      ref: "feature/x",
      commit: git(f.bare.feature, "rev-parse", "HEAD"),
    });
  });
  it("refuses an existing branch, an occupied worktree path and a base that names nothing", async () => {
    const f = await setup();
    const keys = () =>
      fs.existsSync(path.join(f.repo.storage, "objectives"))
        ? fs.readdirSync(path.join(f.repo.storage, "objectives"))
        : [];
    git(f.repo.commonDir, "branch", "feature/taken", "main");
    await expect(
      createObjectiveWorktree(exec, f.repo, {
        idea: "taken",
        base: "main",
        cwd: f.bare.main,
      }),
    ).rejects.toThrow("Branch feature/taken already exists");
    fs.mkdirSync(objectiveWorktree(f.repo, "leftover"));
    await expect(
      createObjectiveWorktree(exec, f.repo, {
        idea: "leftover",
        base: "main",
        cwd: f.bare.main,
      }),
    ).rejects.toThrow("Worktree orca-leftover already exists");
    await expect(
      createObjectiveWorktree(exec, f.repo, {
        idea: "nowhere",
        base: "no-such-branch",
        cwd: f.bare.main,
      }),
    ).rejects.toThrow("Base no-such-branch names no commit");
    expect(keys()).toEqual([]);
    expect(() =>
      git(f.repo.commonDir, "rev-parse", "--verify", "feature/nowhere"),
    ).toThrow();
  });
});

describe("provisionObjective", () => {
  it("journals a clean provisioning as no warning, and a failed one as its warning", async () => {
    const f = await setup();
    const objective = await createObjectiveWorktree(exec, f.repo, {
      idea: "Provisioned",
      base: "main",
      cwd: f.bare.main,
    });
    expect(provisioningOutcome(f.repo, objective.key)).toBeUndefined();
    const scope = new ExecutionScope();
    expect(await provisionObjective(f.repo, objective, scope)).toBeUndefined();
    expect(provisioningOutcome(f.repo, objective.key)).toBeNull();
    fs.mkdirSync(path.join(f.repo.root, ".orca"), { recursive: true });
    fs.writeFileSync(
      path.join(f.repo.root, ".orca", "setup"),
      "echo broken >&2\nexit 3\n",
    );
    const warning = await provisionObjective(
      f.repo,
      objective,
      new ExecutionScope(),
    );
    expect(warning).toMatch(/^Provisioning: FAILED \(rc 3\)/);
    expect(provisioningOutcome(f.repo, objective.key)).toBe(warning);
    expect(
      journalEvents(f.repo, objective.key).filter(
        (e) => e.type === "provisioned",
      ),
    ).toHaveLength(2);
  });
  it("resolves an interruption as a warning instead of rejecting", async () => {
    const f = await setup();
    const objective = await createObjectiveWorktree(exec, f.repo, {
      idea: "Cancelled",
      base: "main",
      cwd: f.bare.main,
    });
    const scope = new ExecutionScope();
    scope.cancel();
    expect(await provisionObjective(f.repo, objective, scope)).toMatch(
      /^Provisioning: interrupted/,
    );
  });
});

describe("finding objectives", () => {
  it("finds by key or slug, preferring one not archived, and by a cwd inside its worktree", async () => {
    const f = await setup();
    const first = await createObjectiveWorktree(exec, f.repo, {
      idea: "Same idea",
      base: "main",
      cwd: f.bare.main,
    });
    expect(findObjective(f.repo, first.key)?.key).toBe(first.key);
    expect(findObjective(f.repo, "same-idea")?.key).toBe(first.key);
    expect(findObjective(f.repo, "nothing")).toBeUndefined();
    // One written under another version exists, and says so when named;
    // an unrelated name still finds nothing.
    const old = await createObjectiveWorktree(exec, f.repo, {
      idea: "Old shape",
      base: "main",
      cwd: f.bare.main,
    });
    const oldFile = path.join(objectiveDir(f.repo, old.key), "objective.json");
    fs.writeFileSync(oldFile, JSON.stringify({ ...old, version: 1 }));
    for (const ref of [old.key, "old-shape"])
      expect(() => findObjective(f.repo, ref)).toThrow(
        /objective\.json is a version 1 record; this Orca reads version 5 only and does not migrate/,
      );
    expect(findObjective(f.repo, "nothing")).toBeUndefined();
    expect(findObjective(f.repo, "same-idea")?.key).toBe(first.key);
    expect(objectiveAtPath(f.repo, old.worktree)).toBeUndefined();
    fs.rmSync(objectiveDir(f.repo, old.key), { recursive: true });
    const nested = path.join(first.worktree, "src", "deep");
    fs.mkdirSync(nested, { recursive: true });
    expect(objectiveAtPath(f.repo, first.worktree)).toBe(first.key);
    expect(objectiveAtPath(f.repo, nested)).toBe(first.key);
    expect(objectiveAtPath(f.repo, f.bare.main)).toBeUndefined();
    expect(objectiveAtPath(f.repo, `${first.worktree}-other`)).toBeUndefined();
    archiveObjective(f.repo, first.key, {
      outcome: "set-aside",
      at: new Date().toISOString(),
    });
    expect(objectiveAtPath(f.repo, first.worktree)).toBeUndefined();
    expect(findObjective(f.repo, "same-idea")?.key).toBe(first.key);
  });
  it("lists every objective not archived, by state, the loaded one marked", async () => {
    const f = await setup();
    const discussing = await createObjectiveWorktree(exec, f.repo, {
      idea: "Discussing one",
      base: "main",
      cwd: f.bare.main,
    });
    const planned = await createObjectiveWorktree(exec, f.repo, {
      idea: "Planned one",
      base: "main",
      cwd: f.bare.main,
    });
    const archived = await createObjectiveWorktree(exec, f.repo, {
      idea: "Archived one",
      base: "main",
      cwd: f.bare.main,
    });
    archiveObjective(f.repo, archived.key, {
      outcome: "set-aside",
      at: new Date().toISOString(),
    });
    updateObjective(f.repo, planned.key, {
      requirements: [
        { id: "R1", text: "a" },
        { id: "R2", text: "b" },
      ],
      constraints: [{ id: "C1", text: "c" }],
    });
    saveDecision(f.repo, planned.key, {
      id: undefined,
      question: "Line endings?",
      state: "decided",
      source: "discussion",
      options: [],
      decision: "LF",
    });
    saveProposal(f.repo, planned.key, draft());
    installPlan(f.repo, planned.key, 1);
    const choices = await objectiveChoices(exec, f.repo, discussing.key);
    expect(choices).toEqual([
      {
        value: discussing.key,
        label: "● Discussing one",
        description: "discussing · feature/discussing-one",
      },
      {
        value: planned.key,
        label: "Planned one",
        description: "ready · feature/planned-one",
      },
    ]);
  });
});

describe("derived state", () => {
  it("asks git about the merge only once every phase is done: idle, then landed", async () => {
    const f = await setup();
    const objective = await createObjectiveWorktree(exec, f.repo, {
      idea: "Lands",
      base: "main",
      cwd: f.bare.main,
    });
    expect(
      await deriveState(exec, f.repo, loadRecords(f.repo, objective.key)),
    ).toBe("discussing");
    updateObjective(f.repo, objective.key, {
      requirements: [{ id: "R1", text: "a" }],
    });
    saveProposal(f.repo, objective.key, {
      ...draft([phase(1)]),
      constraints: [],
      direction: [],
    });
    installPlan(f.repo, objective.key, 1);
    const commit = commitFile(objective.worktree, "a.txt", "a\n");
    updatePhase(f.repo, objective.key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    updatePhase(f.repo, objective.key, "P1", { state: "done", commit });
    expect(await mergedIntoTrunk(exec, f.repo, objective)).toBe(false);
    // No final acceptance covers P1 yet, and the digest says what runs it.
    const pending = await objectiveDigest(exec, f.repo, objective.key);
    expect(pending.state).toBe("verify");
    expect(pending.digest).toContain(
      "Final acceptance: pending; /obj loop runs it",
    );
    settleFinalAcceptance(
      f.repo,
      objective.key,
      commit,
      true,
      intentOf(f.repo, objective.key),
    );
    expect((await objectiveDigest(exec, f.repo, objective.key)).state).toBe(
      "idle",
    );
    git(f.bare.main, "merge", "--ff-only", "feature/lands");
    expect(await mergedIntoTrunk(exec, f.repo, objective)).toBe(true);
    const { state, digest } = await objectiveDigest(
      exec,
      f.repo,
      objective.key,
    );
    expect(state).toBe("landed");
    expect(digest.split("\n")[0]).toBe("Lands · landed");
  });
});
