import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExecutionScope } from "../../../src/core/execution/api.ts";
import { intentDigest } from "../../../src/workflows/orca/objective.ts";
import {
  createObjectiveWorktree,
  currentBase,
  findObjective,
  mergedIntoTrunk,
  objectiveAtPath,
  objectiveDigest,
  objectiveWorktree,
  parseNew,
  provisionObjective,
  readAtTip,
  slugFromIdea,
} from "../../../src/workflows/orca/objective-session.ts";
import {
  archiveObjective,
  installPlan,
  journalEvents,
  loadRecords,
  objectiveDir,
  provisioningOutcome,
  saveProposal,
  settleFinalAcceptance,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import { commitFile, exec, git } from "../../core/worktree/fixture.ts";
import { fixture } from "./fixture.ts";
import { draft, installed, phase } from "./objective-fixture.ts";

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
    // A title that is given names it and its branch; the idea stays whole.
    const titled = await createObjectiveWorktree(exec, f.repo, {
      idea: "Fix the problem that was confirmed.\n{}",
      title: "Fix: the lint\ncache is stale",
      base: "main",
      cwd: f.bare.feature,
    });
    expect(titled).toMatchObject({
      slug: "fix-lint-cache-is-stale",
      title: "Fix: the lint cache is stale",
      idea: "Fix the problem that was confirmed.\n{}",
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
    // A secret that cannot be linked is said too, though it is no failure.
    fs.mkdirSync(path.join(f.repo.root, ".orca", "secrets"), {
      recursive: true,
    });
    fs.writeFileSync(path.join(f.repo.root, ".orca", "secrets", ".env"), "A=1");
    let said: string | undefined;
    const warning = await provisionObjective(
      f.repo,
      objective,
      new ExecutionScope(),
      (text) => {
        said = text;
      },
    );
    expect(warning).toMatch(/^Provisioning: FAILED \(rc 3\)/);
    // The user reads other words than the model, with what to do.
    expect(said?.split("\n")).toEqual([
      `1 secret file was not linked into ${path.basename(objective.worktree)}:`,
      "  .env: git does not ignore this path, so it was not linked (add it to .gitignore)",
      `The setup script failed in ${path.basename(objective.worktree)} (exit code 3).`,
      "Its last output:",
      "  broken",
      "The worktree exists but may lack dependencies. /health setup makes the script again.",
    ]);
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
      (await readAtTip(exec, f.repo, loadRecords(f.repo, objective.key))).state,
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
      "Final acceptance: has not run yet. /obj start runs it",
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

describe("currentBase", () => {
  it("is where the branch and its base part, or nothing without one sure answer", async () => {
    const f = await setup();
    git(f.bare.main, "branch", "trunk");
    const { key, worktree, base } = await createObjectiveWorktree(
      exec,
      f.repo,
      { idea: "Moves", base: "trunk", cwd: f.bare.main },
    );
    const tip = () => git(worktree, "rev-parse", "HEAD");
    const now = (done = false, dropped?: string) =>
      currentBase(
        exec,
        f.repo,
        {
          objective: loadRecords(f.repo, key).objective,
          plan: installed([
            phase(
              1,
              done
                ? {
                    state: "done",
                    commit: tip(),
                    ...(dropped ? { dropped } : {}),
                  }
                : {},
            ),
          ]),
        },
        tip(),
      );
    expect(await now()).toEqual({ commit: base.commit });
    // Nothing is built yet, so the trunk it was moved to is its base.
    const moved = commitFile(f.bare.main, "t.txt", "t\n");
    git(f.bare.main, "branch", "-f", "trunk");
    git(worktree, "rebase", "trunk");
    expect(await now()).toEqual({ commit: moved });
    commitFile(worktree, "a.txt", "a\n");
    expect(await now(true)).toEqual({ commit: moved });
    // Landed: they part at the delivery itself.
    git(f.bare.main, "branch", "-f", "trunk", tip());
    expect(await now(true)).toEqual({
      none: "trunk has the finished phases already",
    });
    // What was dropped is no delivery: they part at the base, as at the start.
    expect(await now(true, "D2")).toEqual({ commit: tip() });
    // Each merged the other's tip: the first of the two is a phase of ours.
    const theirs = git(
      worktree,
      ...["commit-tree", "-m", "x", "-p", moved, `${moved}^{tree}`],
    );
    const ours = tip();
    git(worktree, "merge", "--no-edit", theirs);
    const crossed = git(
      worktree,
      ...["commit-tree", "-m", "x", "-p", theirs, "-p", ours, "HEAD^{tree}"],
    );
    git(f.bare.main, "branch", "-f", "trunk", crossed);
    expect(await now(true)).toEqual({
      none: "the branch and trunk part at more than one commit",
    });
    // Nothing in common, then no ref at all.
    const alone = git(worktree, "commit-tree", "-m", "x", `${moved}^{tree}`);
    git(f.bare.main, "branch", "-f", "trunk", alone);
    expect(await now(true)).toEqual({
      none: "the branch has nothing in common with trunk",
    });
    git(f.bare.main, "branch", "-D", "trunk");
    expect(await now(true)).toEqual({
      none: "git finds no trunk to compare with",
    });
  });
});
