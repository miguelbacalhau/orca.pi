import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  briefDir,
  briefs,
  event,
  events,
  view,
} from "../../../src/workflows/orca/store.ts";
import { fixture } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
describe("shared feature storage", () => {
  it("fails closed on corruption instead of omitting ready work", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    fs.writeFileSync(
      path.join(f.manifest.directory, "events.jsonl"),
      '{"partial":',
    );
    expect(() => events(f.manifest.directory)).toThrow("Truncated");
    fs.writeFileSync(
      path.join(briefDir(f.repo, f.brief.id), "brief.json"),
      "{}",
    );
    expect(() => briefs(f.repo)).toThrow("Corrupt");
  });
});

describe("feature progress projection", () => {
  it("reconstructs item progress and does not attribute an old drain to a new owner", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    event(f.manifest.directory, "owner", { token: "old" });
    event(f.manifest.directory, "cancelling", { owner: "old" });
    event(f.manifest.directory, "drained", { owner: "old", result: "aborted" });
    event(f.manifest.directory, "owner", { token: "new" });
    event(f.manifest.directory, "contract", {
      digest: "spec",
      items: [
        { id: "W1", dependencies: [] },
        { id: "W2", dependencies: ["W1"] },
      ],
    });
    event(f.manifest.directory, "stage", {
      key: "W1/review/round-0",
      stage: "review",
      cwd: "/snapshot",
    });
    event(f.manifest.directory, "item", {
      id: "W2",
      type: "settled",
      status: "blocked",
      detail: "W1",
    });
    const state = view(f.manifest);
    expect(state.cancellation).toBe("none");
    expect(state.items).toMatchObject([
      { id: "W1", stage: "review", dependencies: [] },
      { id: "W2", stage: "blocked", dependencies: ["W1"], blocker: "W1" },
    ]);
  });
  it("keeps heartbeats out of the recent transitions but not the raw tail", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    event(f.manifest.directory, "owner", { token: "t" });
    event(f.manifest.directory, "phase", { phase: "Specification" });
    for (let i = 0; i < 12; i++)
      event(f.manifest.directory, "heartbeat", { token: "t" });
    const state = view(f.manifest);
    expect(state.latest.map((e) => e.type)).toEqual(
      Array(12).fill("heartbeat"),
    );
    expect(state.recent.map((e) => e.type)).toEqual(["owner", "phase"]);
  });
  it("keeps each item's latest retained worktree and branch, never the run's", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    event(f.manifest.directory, "retained-worktree", {
      key: "base",
      cwd: "/wt/base",
      commit: f.manifest.baseCommit,
      branch: null,
    });
    event(f.manifest.directory, "contract", {
      digest: "spec",
      items: [
        { id: "W1", dependencies: [] },
        { id: "W2", dependencies: [] },
      ],
    });
    expect(view(f.manifest).items.map((item) => item.worktree)).toEqual([
      "",
      "",
    ]);
    event(f.manifest.directory, "retained-worktree", {
      key: "W1",
      cwd: "/wt/W1",
      commit: f.manifest.baseCommit,
      branch: "feature/two-files-W1",
    });
    event(f.manifest.directory, "retained-worktree", {
      key: "W1-conflict-0",
      cwd: "/wt/W1-conflict-0",
      commit: f.manifest.baseCommit,
      branch: null,
    });
    event(f.manifest.directory, "retained-worktree", {
      key: "verification-0",
      cwd: "/wt/verification-0",
      commit: f.manifest.baseCommit,
      branch: null,
    });
    expect(view(f.manifest).items).toMatchObject([
      { id: "W1", worktree: "/wt/W1-conflict-0", branch: "" },
      { id: "W2", worktree: "", branch: "" },
    ]);
  });
});
