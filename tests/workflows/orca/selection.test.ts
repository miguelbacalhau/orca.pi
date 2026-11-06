import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import { OrcaController } from "../../../src/workflows/orca/controller.ts";
import {
  createObjective,
  objectiveDir,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  activeRun,
  clearSelection,
  currentPreparation,
  loadedObjective,
  requireObjective,
  runChoices,
  selectedRunProblem,
  selection,
  selectObjective,
  selectPreparation,
  selectRun,
} from "../../../src/workflows/orca/selection.ts";
import {
  archived,
  archiveRun,
  briefDigest,
  briefDir,
  briefs,
  event,
  events,
  launchPreparation,
  repository,
  savePreparation,
} from "../../../src/workflows/orca/store.ts";
import { deadPid, plantLock } from "../../core/execution/fixture.ts";
import { exec } from "../../core/worktree/fixture.ts";
import { content, fixture, healthyRuns, options } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  clearSelection();
  for (const cleanup of cleanups.splice(0)) cleanup();
});
describe("session selection and archive", () => {
  it("loads one objective per session beside the run, and names it to every tool", async () => {
    const f = await fixture();
    const other = await fixture();
    cleanups.push(f.bare.cleanup, other.bare.cleanup);
    const objective = createObjective(f.repo, {
      slug: "two-files",
      title: "Two files",
      base: { ref: "main", commit: f.manifest.baseCommit },
      worktree: path.join(f.repo.root, "orca-two-files"),
    });
    expect(loadedObjective(f.repo)).toBeUndefined();
    expect(() => requireObjective(f.repo, objective.key)).toThrow(
      "not loaded in this session; load it with /orca open",
    );
    expect(() => selectObjective(f.repo, "20261106-120000-missing")).toThrow();
    selectRun(f.repo, f.manifest.id);
    selectObjective(f.repo, objective.key);
    expect(loadedObjective(f.repo)).toBe(objective.key);
    expect(activeRun(f.repo)?.id).toBe(f.manifest.id);
    expect(requireObjective(f.repo, objective.key)).toBe(objective.key);
    expect(() => requireObjective(f.repo, "20261106-120000-other")).toThrow(
      `not the one loaded in this session (${objective.key})`,
    );
    // Another repository's session pointer is not this one's.
    expect(loadedObjective(other.repo)).toBeUndefined();
    // A pointer at records since removed points at nothing.
    fs.rmSync(objectiveDir(f.repo, objective.key), { recursive: true });
    expect(loadedObjective(f.repo)).toBeUndefined();
    selectObjective(f.repo, null);
    clearSelection();
    expect(selection.get()).toBeUndefined();
  });
  it("a selection for another repository is not active", async () => {
    const f = await fixture();
    const other = await fixture();
    cleanups.push(f.bare.cleanup, other.bare.cleanup);
    selectRun(f.repo, f.manifest.id);
    // Every worktree of a repository resolves to the same selection.
    expect(activeRun(await repository(exec, f.bare.feature))?.id).toBe(
      f.manifest.id,
    );
    expect(activeRun(other.repo)).toBeUndefined();
    const prep = savePreparation(other.repo, content);
    selectPreparation(other.repo, prep.id);
    expect(currentPreparation(other.repo)?.id).toBe(prep.id);
    // One session, one repository: selecting in another replaces the target.
    expect(activeRun(other.repo)).toBeUndefined();
    expect(activeRun(f.repo)).toBeUndefined();
    expect(currentPreparation(f.repo)).toBeUndefined();
    clearSelection();
    expect(currentPreparation(other.repo)).toBeUndefined();
  });
  it("resolves a missing or archived selected run to nothing and shows a corrupt one as a broken row", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    selectRun(f.repo, f.manifest.id);
    expect(activeRun(f.repo)?.id).toBe(f.manifest.id);
    selection.set({
      repository: f.repo.commonDir,
      objective: null,
      run: "run-missing",
      preparation: null,
    });
    expect(activeRun(f.repo)).toBeUndefined();
    selectRun(f.repo, f.manifest.id);
    archiveRun(f.manifest);
    expect(activeRun(f.repo)).toBeUndefined();
    expect(() => selectRun(f.repo, f.manifest.id)).toThrow("archived");

    const g = await fixture();
    cleanups.push(g.bare.cleanup);
    selectRun(g.repo, g.manifest.id);
    const reservation = path.join(
      briefDir(g.repo, g.manifest.brief.id),
      "reservation.json",
    );
    const saved = JSON.parse(fs.readFileSync(reservation, "utf8"));
    fs.writeFileSync(
      reservation,
      JSON.stringify({
        ...saved,
        options: { ...saved.options, concurrency: 1 },
      }),
    );
    // The pointer stays, but a broken run is not active: it is a `✕` row.
    expect(activeRun(g.repo)).toBeUndefined();
    expect(selectedRunProblem(g.repo)).toContain("Corrupt launch identity");
    expect(() => selectRun(g.repo, g.manifest.id)).toThrow("unreadable");
    const rows = runChoices(g.repo);
    expect(rows.map((row) => row.value)).toContain(`broken:${g.manifest.id}`);
    expect(rows.find((row) => row.value === `broken:${g.manifest.id}`)).toEqual(
      {
        value: `broken:${g.manifest.id}`,
        label: "✕ Two files",
        description: expect.stringContaining("Corrupt launch identity"),
      },
    );
    // The preparation's reconciliation fails on the same edit, separately.
    expect(
      rows.find((row) => row.value.startsWith("broken:preparation:"))
        ?.description,
    ).toContain("launch artifact changed");
  });
  it("lists all outcomes, favors attention, disambiguates titles, and excludes preparations and briefs", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const prep = savePreparation(f.repo, content);
    const other = launchPreparation(
      f.repo,
      prep.id,
      briefDigest(prep),
      options(),
      f.manifest.baseCommit,
    );
    savePreparation(f.repo, { ...content, title: "Unfinished" });
    event(f.manifest.directory, "terminal", {
      status: "complete",
      commit: f.manifest.baseCommit,
      report: "report.md",
    });
    event(other.directory, "resolution-required", {
      id: "spec-0",
      phase: "Specification",
      reason: "Correct scope",
      file: "resolution.md",
    });
    const choices = runChoices(f.repo, f.manifest.id);
    expect(choices.map((item) => item.value)).toEqual([
      other.id,
      f.manifest.id,
    ]);
    expect(choices[0]?.label).toContain(other.id.slice(-8));
    expect(choices[1]?.label).toContain("● ");
    expect(choices[1]?.description).toBe("✓ done · setup");
    expect(choices[0]?.description).toBe("! needs input · setup");
    archiveRun(other);
    expect(runChoices(f.repo).map((item) => item.value)).toEqual([
      f.manifest.id,
    ]);
    expect(briefs(f.repo)).toHaveLength(2);
    expect(archived(f.manifest)).toBe(false);
    expect(healthyRuns(f.repo)).toHaveLength(2);
  });
  it("refuses a held owner, takes over a crashed one, and prevents archived execution", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const lock = path.join(f.manifest.directory, "owner");
    const owner = acquireOwnership(lock);
    expect(() => archiveRun(f.manifest)).toThrow("is held");
    owner.release();
    // A crashed owner never drained; holding its lock is proof enough.
    event(f.manifest.directory, "owner", { token: "previous" });
    const token = plantLock(lock, { pid: await deadPid() });
    archiveRun(f.manifest);
    expect(
      events(f.manifest.directory).find((e) => e.type === "reclaimed")?.data,
    ).toMatchObject({ previous: { token }, pid: process.pid });
    expect(() =>
      new OrcaController(f.pi).start(f.ctx, f.repo, f.manifest),
    ).toThrow("archived");
    expect(
      fs.existsSync(path.join(f.manifest.directory, "manifest.json")),
    ).toBe(true);
  });
});
