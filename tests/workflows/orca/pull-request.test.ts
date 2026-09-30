import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { Report } from "../../../src/workflows/orca/controller.ts";
import { orcaPullRequestContext } from "../../../src/workflows/orca/pull-request.ts";
import {
  archiveRun,
  briefDigest,
  event,
  launchPreparation,
  savePreparation,
  writeJson,
} from "../../../src/workflows/orca/store.ts";
import { exec } from "../../core/worktree/fixture.ts";
import { content, fixture, options } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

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
  it("renders the report of the run that targets the branch, with nothing selected", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const ctx = { cwd: f.bare.main } as ExtensionContext;
    const provider = orcaPullRequestContext(exec as ExtensionAPI);

    // The run has not produced a report yet: git alone.
    expect(await provider(ctx, "feature/two-files")).toBeUndefined();

    writeJson(
      path.join(f.manifest.directory, "report.json"),
      report(f.manifest.id, f.manifest.baseCommit),
    );
    const context = await provider(ctx, "feature/two-files");
    expect(context?.label).toBe("Orca run report for Two files");
    expect(context?.markdown).toContain("# Orca complete");
    expect(context?.markdown).toContain("R1: met — a.txt exists");
    expect(context?.markdown).toContain("## Usage");
    expect(context?.markdown).toContain("Unreported attempts: 0");

    // No run targets another branch.
    expect(await provider(ctx, "feature/other")).toBeUndefined();

    // The newest reported run for the branch wins; an archived one is ignored.
    const prep = savePreparation(f.repo, { ...content, title: "Second" });
    const second = launchPreparation(
      f.repo,
      prep.id,
      briefDigest(prep),
      options(),
      f.manifest.baseCommit,
    );
    expect((await provider(ctx, "feature/two-files"))?.label).toBe(
      "Orca run report for Two files",
    );
    writeJson(
      path.join(second.directory, "report.json"),
      report(second.id, second.baseCommit),
    );
    expect((await provider(ctx, "feature/two-files"))?.label).toBe(
      "Orca run report for Second",
    );
    event(second.directory, "drained", { owner: "none", result: "completed" });
    archiveRun(second);
    expect((await provider(ctx, "feature/two-files"))?.label).toBe(
      "Orca run report for Two files",
    );
  });

  it("skips a candidate whose report or records do not read for the next one", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const ctx = { cwd: f.bare.main } as ExtensionContext;
    const provider = orcaPullRequestContext(exec as ExtensionAPI);
    writeJson(
      path.join(f.manifest.directory, "report.json"),
      report(f.manifest.id, f.manifest.baseCommit),
    );
    const prep = savePreparation(f.repo, { ...content, title: "Second" });
    const second = launchPreparation(
      f.repo,
      prep.id,
      briefDigest(prep),
      options(),
      f.manifest.baseCommit,
    );
    fs.writeFileSync(path.join(second.directory, "report.json"), "{");
    expect((await provider(ctx, "feature/two-files"))?.label).toBe(
      "Orca run report for Two files",
    );
    // A broken run is never a candidate, and does not hide the others.
    writeJson(
      path.join(second.directory, "report.json"),
      report(second.id, second.baseCommit),
    );
    fs.writeFileSync(path.join(second.directory, "events.jsonl"), "{\n");
    expect((await provider(ctx, "feature/two-files"))?.label).toBe(
      "Orca run report for Two files",
    );
  });
});
