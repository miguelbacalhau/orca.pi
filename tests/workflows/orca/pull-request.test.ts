import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { Report } from "../../../src/workflows/orca/controller.ts";
import { orcaPullRequestContext } from "../../../src/workflows/orca/pull-request.ts";
import { selectRun } from "../../../src/workflows/orca/session.ts";
import { writeJson } from "../../../src/workflows/orca/store.ts";
import { exec } from "../../core/worktree/fixture.ts";
import { fixture } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A pi that can run git for `repository()` and record a run selection. */
function session(cwd: string) {
  const entries: SessionEntry[] = [];
  const pi = {
    ...exec,
    appendEntry: (customType: string, data: unknown) =>
      entries.push({ type: "custom", customType, data } as SessionEntry),
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd,
    sessionManager: { getBranch: () => entries },
  } as unknown as ExtensionContext;
  return { pi, ctx };
}

function report(runId: string, commit: string): Report {
  return {
    version: 1,
    runId,
    status: "complete",
    commit,
    branch: "feature/two-files",
    branchVerified: true,
    coverage: [{ briefId: "R1", met: true, evidence: "a.txt exists" }],
    items: [{ id: "item-1", status: "complete", detail: "wrote a.txt" }],
    blockers: [],
    retained: [],
    evidence: "checks passed",
    findings: [],
    deviations: [],
    cleanupErrors: [],
    usage: "unavailable",
  };
}

describe("orcaPullRequestContext", () => {
  it("renders the selected run's report for its own branch, and nothing otherwise", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const s = session(f.bare.main);
    const provider = orcaPullRequestContext(s.pi);

    // No selection: git alone.
    expect(await provider(s.ctx, "feature/two-files")).toBeUndefined();

    // Selected, but the run has not produced a report yet.
    selectRun(s.pi, f.repo, f.manifest.id);
    expect(await provider(s.ctx, "feature/two-files")).toBeUndefined();

    writeJson(
      path.join(f.manifest.directory, "report.json"),
      report(f.manifest.id, f.manifest.baseCommit),
    );
    const context = await provider(s.ctx, "feature/two-files");
    expect(context?.label).toBe("Orca run report for Two files");
    expect(context?.markdown).toContain("# Orca complete");
    expect(context?.markdown).toContain("R1: met — a.txt exists");

    // A run for another branch says nothing about this one.
    expect(await provider(s.ctx, "feature/other")).toBeUndefined();

    // Deselecting drops it again.
    selectRun(s.pi, f.repo, null);
    expect(await provider(s.ctx, "feature/two-files")).toBeUndefined();
  });
});
