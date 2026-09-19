import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import { OrcaController } from "../../../src/workflows/orca/controller.ts";
import {
  activeRun,
  currentPreparation,
  restoreTargets,
  runChoices,
  runIndicator,
  selectPreparation,
  selectRun,
} from "../../../src/workflows/orca/session.ts";
import {
  archived,
  archiveRun,
  briefDigest,
  briefs,
  event,
  launchPreparation,
  manifests,
  repository,
  savePreparation,
} from "../../../src/workflows/orca/store.ts";
import { exec } from "../../core/worktree/fixture.ts";
import { content, fixture, options } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
function session() {
  const entries: SessionEntry[] = [];
  const pi = {
    appendEntry: (customType: string, data: unknown) =>
      entries.push({ type: "custom", customType, data } as SessionEntry),
  } as unknown as ExtensionAPI;
  const ctx = {
    sessionManager: { getBranch: () => entries },
  } as unknown as ExtensionContext;
  return { pi, ctx, entries };
}
describe("session selection, archive and footer", () => {
  it("shares runs across worktrees but isolates selections by session and repository", async () => {
    const f = await fixture();
    const other = await fixture();
    cleanups.push(f.bare.cleanup, other.bare.cleanup);
    const a = session();
    const b = session();
    selectRun(a.pi, f.repo, f.manifest.id);
    expect(activeRun(a.ctx, await repository(exec, f.bare.feature))?.id).toBe(
      f.manifest.id,
    );
    expect(activeRun(b.ctx, f.repo)).toBeUndefined();
    expect(activeRun(a.ctx, other.repo)).toBeUndefined();
    restoreTargets(a.pi, a.ctx, other.repo);
    expect(activeRun(a.ctx, f.repo)).toBeUndefined();
    selectRun(a.pi, f.repo, f.manifest.id);
    archiveRun(f.manifest);
    expect(activeRun(a.ctx, f.repo)).toBeUndefined();
    restoreTargets(a.pi, a.ctx, f.repo);
    expect(a.entries.at(-1)).toMatchObject({ data: { id: null } });
  });
  it("restores preparations and repairs activation after a committed launch interruption", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const s = session();
    selectRun(s.pi, f.repo, f.manifest.id);
    const prep = savePreparation(f.repo, content);
    selectPreparation(s.pi, f.repo, prep.id);
    expect(restoreTargets(s.pi, s.ctx, f.repo).preparation).toEqual(prep);
    expect(currentPreparation(s.ctx, f.repo)).toEqual(prep);
    const launched = launchPreparation(
      f.repo,
      prep.id,
      briefDigest(prep),
      options(),
      f.manifest.baseCommit,
    );
    expect(restoreTargets(s.pi, s.ctx, f.repo).active?.id).toBe(launched.id);
    expect(currentPreparation(s.ctx, f.repo)).toBeUndefined();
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
    expect(choices[1]?.description).toContain("complete");
    expect(choices[0]?.description).toContain("awaiting-resolution");
    archiveRun(other);
    expect(runChoices(f.repo).map((item) => item.value)).toEqual([
      f.manifest.id,
    ]);
    expect(briefs(f.repo)).toHaveLength(2);
    expect(archived(f.manifest)).toBe(false);
    expect(manifests(f.repo)).toHaveLength(2);
  });
  it("condenses the executing run into a short footer indicator", () => {
    const state = (patch: object) =>
      ({
        phase: "Setup",
        items: [],
        resolutions: [],
        cancellation: "none",
        ...patch,
      }) as unknown as Parameters<typeof runIndicator>[0];
    expect(runIndicator(state({ phase: "Specification" }), 0)).toBe(
      "⠋ orca spec",
    );
    expect(runIndicator(state({ phase: "Planning" }), 1)).toBe("⠙ orca plan");
    expect(runIndicator(state({ phase: "Setup" }), 10)).toBe("⠋ orca setup");
    expect(
      runIndicator(
        state({
          phase: "Implementation",
          items: [{ stage: "succeeded" }, { stage: "implement" }],
        }),
        0,
      ),
    ).toBe("⠋ orca build 1/2");
    expect(
      runIndicator(
        state({
          phase: "Planning",
          resolutions: [{}],
          cancellation: "cancelling",
        }),
        0,
      ),
    ).toBe("! orca needs you");
    expect(runIndicator(state({ cancellation: "requested" }), 0)).toBe(
      "✕ orca cancelling",
    );
  });
  it("requires established drain and no unresolved owners, and prevents archived execution", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const owner = acquireOwnership(path.join(f.manifest.directory, "owner"));
    expect(() => archiveRun(f.manifest)).toThrow("ownership exists");
    owner.release();
    event(f.manifest.directory, "owner", { token: "previous" });
    expect(() => archiveRun(f.manifest)).toThrow("not established drain");
    event(f.manifest.directory, "drained", {
      owner: "previous",
      result: "aborted",
    });
    archiveRun(f.manifest);
    expect(() =>
      new OrcaController(f.pi).start(f.ctx, f.repo, f.manifest),
    ).toThrow("archived");
    expect(
      fs.existsSync(path.join(f.manifest.directory, "manifest.json")),
    ).toBe(true);
  });
});
