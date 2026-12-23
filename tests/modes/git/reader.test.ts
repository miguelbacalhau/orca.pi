import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readPanel } from "../../../src/modes/git/mode.ts";
import { worktrees } from "../../../src/session/worktrees/api.ts";
import {
  type BareRepo,
  commitFile,
  createBareRepo,
  exec,
  git,
} from "../../core/worktree/fixture.ts";

let repo: BareRepo;
const pi = exec as ExtensionAPI;
beforeAll(() => {
  repo = createBareRepo();
});
afterAll(() => {
  repo.cleanup();
});

describe("git panel reader", () => {
  it("reads the active checkout's whole recent log and exact status prefixes", async () => {
    for (let index = 0; index < 11; index++)
      commitFile(repo.main, "tracked.txt", `${index}\n`);
    fs.writeFileSync(path.join(repo.main, "tracked.txt"), "modified\n");
    fs.writeFileSync(path.join(repo.main, "added.txt"), "added\n");
    git(repo.main, "add", "added.txt");
    fs.writeFileSync(path.join(repo.main, "added.txt"), "mixed\n");
    fs.writeFileSync(path.join(repo.main, "untracked.txt"), "untracked\n");
    const panel = await readPanel(pi, repo.main);
    expect(panel.snapshot?.active).toBe(repo.main);
    expect(panel.status).toEqual([
      "AM added.txt",
      " M tracked.txt",
      "?? untracked.txt",
    ]);
    // Eleven commits on top of the fixture's one: the screen clips, not the read.
    expect(panel.log).toHaveLength(12);
    const feature = await readPanel(pi, repo.feature);
    expect(feature.status).toEqual([]);
    expect(feature.log[0]).toContain("feat: add feature file");
  });

  it("leaves what this session knows of its own worktree alone while visiting another", async () => {
    await readPanel(pi, repo.main);
    const visited = await readPanel(pi, repo.feature, true);
    expect(visited.snapshot?.active).toBe(repo.feature);
    expect(worktrees.get()?.active).toBe(repo.main);
  });

  it("reads the log without colors, whatever the user's color.ui says", async () => {
    git(repo.commonDir, "config", "color.ui", "always");
    try {
      const panel = await readPanel(pi, repo.main);
      expect(panel.log.length).toBeGreaterThan(0);
      for (const line of [...panel.log, ...panel.status])
        expect(line).not.toContain("\x1b");
    } finally {
      git(repo.commonDir, "config", "--unset", "color.ui");
    }
  });

  it("preserves status on an unborn branch and returns an empty log", async () => {
    const unborn = path.join(repo.root, "unborn");
    git(
      repo.commonDir,
      "worktree",
      "add",
      "-q",
      "--orphan",
      "-b",
      "unborn",
      unborn,
    );
    fs.writeFileSync(path.join(unborn, "staged.txt"), "new\n");
    git(unborn, "add", "staged.txt");
    fs.writeFileSync(path.join(unborn, "notes.md"), "notes\n");
    const panel = await readPanel(pi, unborn);
    expect(panel.snapshot?.active).toBe(unborn);
    expect(panel.status).toEqual(["A  staged.txt", "?? notes.md"]);
    expect(panel.log).toEqual([]);
  });

  it("skips per-checkout reads at the bare root and outside supported layouts", async () => {
    const root = await readPanel(pi, repo.root);
    expect(root.snapshot?.active).toBeUndefined();
    expect(root.status).toEqual([]);
    expect(root.log).toEqual([]);
    const outside = await readPanel(pi, path.dirname(repo.root));
    expect(outside).toEqual({ snapshot: undefined, status: [], log: [] });
  });

  it("propagates genuine status, log, and rev-parse failures", async () => {
    for (const command of ["status", "log", "rev-parse"]) {
      const failing = {
        exec: (file: string, args: string[], options: { cwd?: string }) =>
          args[0] === command &&
          (command !== "rev-parse" || args.includes("--verify"))
            ? Promise.resolve({
                stdout: "",
                stderr: "repository read failed",
                code: 128,
                killed: false,
              })
            : exec.exec(file, args, options),
      } as ExtensionAPI;
      await expect(readPanel(failing, repo.main)).rejects.toThrow(
        "repository read failed",
      );
    }
  });
});
