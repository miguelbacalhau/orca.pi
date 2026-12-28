import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checksFile,
  checksStatus,
  installChecks,
  type RepoCheck,
  readChecks,
  sourceDigests,
  toCommand,
} from "../../../src/workflows/orca/checks.ts";
import { recordInstalled } from "../../../src/workflows/orca/installed.ts";
import {
  type BareRepo,
  commitFile,
  createBareRepo,
  exec,
  git,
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

  it("says whether the checks were edited only of the file Orca wrote", async () => {
    const bare = layout();
    const edited = async () => {
      const status = await checksStatus(exec, bare.root);
      if (status.state !== "current") throw new Error(status.state);
      return status.edited;
    };
    await recordInstalled(
      bare.root,
      "checks",
      (text) => ({ stamped: text, proposed: text }),
      (before) =>
        installChecks(exec, bare.root, checks, {
          sources: ["package.json"],
          before,
        }),
    );
    const installed = readChecks(bare.root);
    if (installed.state !== "valid") throw new Error(installed.state);
    const { file } = installed;
    expect(await edited()).toBe(false);
    // Laid out otherwise they are the same checks. In another order they are
    // not: they run in it, and one may need what another left.
    write(bare.root, file);
    expect(await edited()).toBe(false);
    write(bare.root, { ...file, checks: [...checks].reverse() });
    expect(await edited()).toBe(true);
    write(bare.root, { ...file, checks: checks.slice(1) });
    expect(await edited()).toBe(true);
    write(bare.root, {
      ...file,
      checks: [{ ...checks[0], timeout: 1 }, ...checks.slice(1)],
    });
    expect(await edited()).toBe(true);
    // Another provenance, so another install: nothing is known of it.
    write(bare.root, {
      ...file,
      provenance: { ...file.provenance, derivedAt: "2026-01-01" },
    });
    expect(await edited()).toBeUndefined();
  });

  it("never drifts by Markdown, whether a directory has any or not", async () => {
    const bare = layout();
    commitFile(bare.main, "README.md", "one\n");
    commitFile(bare.main, "tools/run", "one\n");
    const file = await installChecks(exec, bare.root, checks, {
      sources: ["package.json", "README.md", "tools", "tools/"],
    });
    expect(Object.keys(file.provenance.sources).sort()).toEqual([
      "package.json",
      "tools",
      "tools/",
    ]);
    const status = () => checksStatus(exec, bare.root);
    // The first Markdown of a directory, more of it, and the last that goes.
    commitFile(bare.main, "README.md", "two\n");
    commitFile(bare.main, "tools/notes.md", "one\n");
    expect((await status()).state).toBe("current");
    git(bare.main, "rm", "-q", "tools/notes.md");
    git(bare.main, "commit", "-qm", "no notes");
    expect((await status()).state).toBe("current");
    // Beside a real change only that one is named, and Markdown that comes or
    // goes makes of the drift no other one, which would bring back a
    // dismissed warning.
    commitFile(bare.main, "tools/run", "two\n");
    const drifted = await status();
    expect(drifted).toMatchObject({
      state: "drifted",
      changed: ["tools", "tools/"],
    });
    commitFile(bare.main, "tools/more.md", "one\n");
    expect(await status()).toEqual(drifted);
    commitFile(bare.main, "tools/run", "three\n");
    expect(await status()).not.toEqual(drifted);
  });

  it("reads a file from before Markdown was left out by the digests that has", async () => {
    const bare = layout();
    commitFile(bare.main, "README.md", "one\n");
    commitFile(bare.main, "tools/notes.md", "one\n");
    commitFile(bare.main, "tools/run", "one\n");
    const sources = ["package.json", "README.md", "tools"];
    write(bare.root, {
      provenance: {
        derivedAt: "2026-11-06T10:00:00.000Z",
        sources: await sourceDigests(exec, bare.root, "main", sources),
      },
      checks,
    });
    const status = () => checksStatus(exec, bare.root);
    commitFile(bare.main, "README.md", "two\n");
    expect((await status()).state).toBe("current");
    // Its digest of a directory cannot say what moved there. One warning is
    // all that comes of it, whatever Markdown follows.
    commitFile(bare.main, "tools/notes.md", "two\n");
    const drifted = await status();
    expect(drifted).toMatchObject({ state: "drifted", changed: ["tools"] });
    commitFile(bare.main, "tools/more.md", "one\n");
    expect(await status()).toEqual(drifted);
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
    // One that is there and cannot be opened is not absent: a directory in
    // its place reads like a file without permission.
    fs.rmSync(checksFile(bare.root));
    fs.mkdirSync(checksFile(bare.root));
    expect(readChecks(bare.root)).toEqual({
      state: "invalid",
      reason: "it cannot be opened (EISDIR): fix its permissions, or delete it",
    });
    fs.rmdirSync(checksFile(bare.root));
    expect(readChecks(bare.root)).toEqual({ state: "absent" });
  });
});

describe("a check's paths", () => {
  const provenance = { derivedAt: "2026-11-06T10:00:00.000Z", sources: {} };
  const e2e = (paths: unknown, gate = "final") => ({
    ...checks[2],
    gate,
    paths,
  });
  it("are literal paths from the root, on a final check only", async () => {
    const bare = layout();
    const file = {
      provenance,
      checks: [...checks.slice(0, 2), e2e(["art", "assets/a b/:x.png"])],
    };
    write(bare.root, file);
    expect(readChecks(bare.root)).toEqual({ state: "valid", file });
    // The command that runs has none: a line is the same with or without.
    expect(toCommand(file.checks[2] as RepoCheck)).toEqual(
      toCommand(checks[2]),
    );

    write(bare.root, { provenance, checks: [e2e(["art"], "phase")] });
    expect(readChecks(bare.root)).toEqual({
      state: "invalid",
      reason: "check e2e has paths, which only a final check may have",
    });
    for (const bad of [
      "/art",
      "art/",
      ".",
      "./art",
      "art/../src",
      "..",
      "art//x",
      "art/*.png",
      "art/?",
      "art/[ab]",
      "art\0test",
    ]) {
      write(bare.root, { provenance, checks: [e2e(["art", bad])] });
      expect(readChecks(bare.root)).toEqual({
        state: "invalid",
        reason: `check e2e has the path "${bad}", which is no literal path from the root`,
      });
      await expect(
        installChecks(exec, bare.root, [e2e(["art", bad]) as RepoCheck], {
          sources: [],
        }),
      ).rejects.toThrow("no literal path");
    }
    for (const none of [[], [""], "art", [1]]) {
      write(bare.root, { provenance, checks: [e2e(none)] });
      expect(readChecks(bare.root)).toEqual({
        state: "invalid",
        reason: "schema mismatch",
      });
    }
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
