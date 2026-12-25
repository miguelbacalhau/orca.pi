import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checksFile,
  checksStatus,
  installChecks,
  type RepoCheck,
  readChecks,
  toCommand,
} from "../../../src/workflows/orca/checks.ts";
import {
  type BareRepo,
  commitFile,
  createBareRepo,
  exec,
} from "../../core/worktree/fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function layout(): BareRepo {
  const bare = createBareRepo();
  cleanups.push(bare.cleanup);
  commitFile(bare.main, "package.json", "{}\n");
  return bare;
}

const checks: RepoCheck[] = [
  { id: "typecheck", run: "bun run typecheck", timeout: 300, gate: "phase" },
  { id: "test", run: "bun run test", timeout: 600, gate: "phase" },
  { id: "e2e", run: "bun run e2e", timeout: 1800, gate: "final" },
];

function write(root: string, value: unknown): void {
  fs.mkdirSync(path.dirname(checksFile(root)), { recursive: true });
  fs.writeFileSync(
    checksFile(root),
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

describe(".orca/checks.json", () => {
  it("installs with provenance and reads back current", async () => {
    const bare = layout();
    expect(await checksStatus(exec, bare.root)).toEqual({ state: "absent" });

    const file = await installChecks(exec, bare.root, checks, {
      sources: ["package.json", "missing.yml"],
      date: new Date("2026-11-06T10:00:00.000Z"),
    });

    expect(file.provenance.derivedAt).toBe("2026-11-06T10:00:00.000Z");
    expect(file.provenance.sources["package.json"]).toMatch(/^[0-9a-f]{64}$/);
    expect(file.provenance.sources["missing.yml"]).toBe("-");
    expect(readChecks(bare.root)).toEqual({ state: "valid", file });
    expect(await checksStatus(exec, bare.root)).toEqual({
      state: "current",
      file,
    });
  });

  it("drifts when a source changes, appears, or goes away on the trunk", async () => {
    const bare = layout();
    commitFile(bare.main, ".github/workflows/ci.yml", "on: push\n");
    await installChecks(exec, bare.root, checks, {
      sources: ["package.json", ".github/workflows", "later.txt"],
    });
    commitFile(bare.main, ".github/workflows/ci.yml", "on: [push]\n");
    commitFile(bare.main, "later.txt", "now\n");
    const drifted = await checksStatus(exec, bare.root);
    expect(drifted).toMatchObject({
      state: "drifted",
      changed: [".github/workflows", "later.txt"],
      current: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    // What the trunk holds now is in the digest: the same again, another once it moves.
    expect(await checksStatus(exec, bare.root)).toEqual(drifted);
    commitFile(bare.main, "later.txt", "and now\n");
    const further = await checksStatus(exec, bare.root);
    expect(further.state).toBe("drifted");
    if (drifted.state === "drifted" && further.state === "drifted") {
      expect(further.changed).toEqual(drifted.changed);
      expect(further.current).not.toBe(drifted.current);
    }
  });

  it("is invalid when it is not JSON, mismatches the schema, or repeats an id", () => {
    const bare = layout();
    write(bare.root, "{");
    expect(readChecks(bare.root)).toEqual({
      state: "invalid",
      reason: "not JSON",
    });
    const provenance = { derivedAt: "x", sources: {} };
    write(bare.root, {
      provenance,
      checks: [{ id: "a", run: "true", timeout: 0, gate: "phase" }],
    });
    expect(readChecks(bare.root)).toEqual({
      state: "invalid",
      reason: "schema mismatch",
    });
    write(bare.root, { provenance, checks: [checks[0], checks[0]] });
    expect(readChecks(bare.root)).toEqual({
      state: "invalid",
      reason: "duplicate check id typecheck",
    });
  });
});

describe("toCommand", () => {
  it("runs a check through bash with its timeout in milliseconds", () => {
    expect(toCommand(checks[0])).toEqual({
      id: "typecheck",
      command: "bash",
      args: ["-c", "bun run typecheck"],
      timeout: 300000,
    });
  });
});
