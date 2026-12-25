import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import type { SetupStatus } from "../../../src/core/provision/api.ts";
import type {
  ChecksFile,
  ChecksStatus,
} from "../../../src/workflows/orca/checks.ts";
import {
  isLiveId,
  legacyLocks,
  liveIssues,
} from "../../../src/workflows/orca/health-live.ts";
import { executorLock } from "../../../src/workflows/orca/objective-store.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

const file = (gates: ("phase" | "final")[]): ChecksFile => ({
  provenance: { derivedAt: "2026-12-25T10:00:00.000Z", sources: {} },
  checks: gates.map((gate, i) => ({
    id: `c${i}`,
    run: "true",
    timeout: 60,
    gate,
  })),
});
const current: SetupStatus = {
  state: "current",
  fingerprint: "f1",
  header: {},
  lines: 3,
};
const fine: ChecksStatus = { state: "current", file: file(["phase"]) };
const ids = (setup: SetupStatus, checks: ChecksStatus) =>
  liveIssues({ setup, checks, locks: [] }).map(
    ({ id, level, state }) => `${id} ${level} ${state}`,
  );

describe("live health issues", () => {
  it("has none while the setup and the checks are current", () => {
    expect(ids(current, fine)).toEqual([]);
  });

  it("opens a new project with what stops a build first, then that it is not set up", () => {
    const issues = liveIssues({
      setup: { state: "absent" },
      checks: { state: "absent" },
      locks: [],
    });
    expect(issues.map(({ id, level, fix }) => [id, level, fix])).toEqual([
      ["checks", "blocking", "setup"],
      ["setup", "warning", "setup"],
    ]);
    expect(issues[1].title).toMatch(/^No setup script yet/);
  });

  it("blocks on checks that do not read or gate no phase, and only warns of drift", () => {
    expect(ids(current, { state: "invalid", reason: "not JSON" })).toEqual([
      "checks blocking invalid:not JSON",
    ]);
    expect(ids(current, { state: "current", file: file(["final"]) })).toEqual([
      "checks blocking no-phase:2026-12-25T10:00:00.000Z",
    ]);
    // Drifted checks without a phase check still stop a build.
    expect(
      ids(current, {
        state: "drifted",
        file: file([]),
        changed: ["ci.yml"],
        current: "d1",
      }),
    ).toEqual(["checks blocking no-phase:2026-12-25T10:00:00.000Z"]);
    expect(
      ids(current, {
        state: "drifted",
        file: file(["phase"]),
        changed: ["ci.yml", "package.json"],
        current: "d1",
      }),
    ).toEqual(["checks warning drifted:d1"]);
  });

  it("binds the state of a drifted setup to what the trunk holds now", () => {
    const drifted = (now: string): SetupStatus => ({
      state: "drifted",
      fingerprint: "f1",
      current: now,
      changed: ["package.json"],
      header: {},
      lines: 3,
    });
    expect(ids(drifted("f2"), fine)).toEqual(["setup warning drifted:f2"]);
    expect(ids(drifted("f3"), fine)).toEqual(["setup warning drifted:f3"]);
    expect(ids({ state: "unstamped", lines: 4 }, fine)).toEqual([
      "setup warning unstamped",
    ]);
  });

  it("finds a lock an older build left, and not one that is held or free", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-live-"));
    made.push(root);
    const repo: Repository = {
      root,
      commonDir: path.join(root, ".bare"),
      storage: path.join(root, ".orca", "pi"),
    };
    expect(legacyLocks(repo)).toEqual([]);
    // A look that fails says so: nothing it did not see counts as gone.
    fs.mkdirSync(repo.storage, { recursive: true });
    fs.writeFileSync(path.join(repo.storage, "objectives"), "");
    expect(() => legacyLocks(repo)).toThrow();
    fs.rmSync(path.join(repo.storage, "objectives"));
    const keys = [
      "20261225-100000-old",
      "20261225-100001-held",
      "20261225-100002-free",
    ];
    for (const key of keys) {
      const dir = path.join(repo.storage, "objectives", key);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "objective.json"), "{}");
    }
    fs.mkdirSync(executorLock(repo, keys[0]));
    const held = acquireOwnership(executorLock(repo, keys[1]));
    try {
      const locks = legacyLocks(repo);
      expect(locks).toEqual([
        {
          objective: keys[0],
          name: "executor",
          directory: executorLock(repo, keys[0]),
        },
      ]);
      const [issue] = liveIssues({ setup: current, checks: fine, locks });
      expect(issue).toMatchObject({
        id: `lock:${keys[0]}:executor`,
        level: "warning",
        fix: "manual",
        state: "legacy",
      });
      expect(issue.advice).toContain(executorLock(repo, keys[0]));
    } finally {
      held.release();
    }
  });

  it("tells a live issue's id from an entry's", () => {
    expect(["setup", "checks", "lock:k:executor"].every(isLiveId)).toBe(true);
    expect(isLiveId("H-20261225100000-ab12cd34")).toBe(false);
  });
});
