import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createObjective,
  objectiveDir,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  clearSelection,
  loadedObjective,
  requireObjective,
  selection,
  selectObjective,
} from "../../../src/workflows/orca/selection.ts";
import { fixture } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  clearSelection();
  for (const cleanup of cleanups.splice(0)) cleanup();
});
describe("session selection and archive", () => {
  it("loads one objective per session, and names it to every tool", async () => {
    const f = await fixture();
    const other = await fixture();
    cleanups.push(f.bare.cleanup, other.bare.cleanup);
    const objective = createObjective(f.repo, {
      slug: "two-files",
      title: "Two files",
      base: { ref: "main", commit: "a".repeat(40) },
      worktree: path.join(f.repo.root, "orca-two-files"),
    });
    expect(loadedObjective(f.repo)).toBeUndefined();
    expect(() => requireObjective(f.repo, objective.key)).toThrow(
      "not loaded in this session; load it with /obj open",
    );
    expect(() => selectObjective(f.repo, "20261106-120000-missing")).toThrow();
    selectObjective(f.repo, objective.key);
    expect(loadedObjective(f.repo)).toBe(objective.key);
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
});
