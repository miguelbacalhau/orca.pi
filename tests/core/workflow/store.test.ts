import { Buffer } from "node:buffer";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendJournal,
  createRunPaths,
  listRuns,
  readJournal,
  workflowsDir,
  writeMetadata,
} from "../../../src/core/workflow/store.ts";
import type { WorkflowMetadata } from "../../../src/core/workflow/types.ts";

/** Suffixes the mocked randomBytes hands out, in order, before going random. */
const seededSuffixes = vi.hoisted(() => [] as string[]);

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomBytes: (size: number) => {
      const seeded = seededSuffixes.shift();
      return seeded === undefined
        ? actual.randomBytes(size)
        : Buffer.from(seeded, "hex");
    },
  };
});

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-store-"));
  tempDirs.push(dir);
  return dir;
}

function metadata(overrides: Partial<WorkflowMetadata> = {}): WorkflowMetadata {
  return {
    id: "20260907-100000-review-abc123",
    name: "review",
    description: "Reviews things",
    cwd: "/some/project",
    status: "running",
    startedAt: "2026-09-07T10:00:00.000Z",
    phases: ["Scope", "Review"],
    ...overrides,
  };
}

afterEach(() => {
  seededSuffixes.length = 0;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("workflowsDir", () => {
  it("anchors the directory at <parentCwd>/.pi/workflows", () => {
    expect(workflowsDir("/some/project")).toBe(
      path.join("/some/project", ".pi", "workflows"),
    );
  });
});

describe("createRunPaths", () => {
  const fixedNow = new Date(Date.UTC(2026, 8, 7, 10, 0, 0));

  it("builds a timestamped id, the paired .jsonl/.json paths, and reserves the journal", () => {
    const dir = workflowsDir(makeTempDir());

    const paths = createRunPaths(dir, "Review Changes", fixedNow);

    expect(paths.id).toMatch(/^20260907-100000-review-changes-[0-9a-f]{6}$/);
    expect(paths.journalFile).toBe(path.join(dir, `${paths.id}.jsonl`));
    expect(paths.metadataFile).toBe(path.join(dir, `${paths.id}.json`));
    expect(fs.readFileSync(paths.journalFile, "utf8")).toBe("");
    expect(fs.existsSync(paths.metadataFile)).toBe(false);
  });

  it("does not collide for two same-name runs in the same second", () => {
    const dir = makeTempDir();

    const first = createRunPaths(dir, "review", fixedNow);
    const second = createRunPaths(dir, "review", fixedNow);

    expect(first.id).not.toBe(second.id);
    expect(first.journalFile).not.toBe(second.journalFile);
  });

  it("draws another suffix when the first candidate is taken", () => {
    const dir = makeTempDir();
    seededSuffixes.push("aaaaaa", "aaaaaa", "bbbbbb");

    const first = createRunPaths(dir, "review", fixedNow);
    const second = createRunPaths(dir, "review", fixedNow);

    expect(first.id).toBe("20260907-100000-review-aaaaaa");
    expect(second.id).toBe("20260907-100000-review-bbbbbb");
  });

  it("falls back to 'workflow' for a name with no usable characters", () => {
    const paths = createRunPaths(makeTempDir(), "!!!", fixedNow);
    expect(paths.id).toMatch(/^20260907-100000-workflow-[0-9a-f]{6}$/);
  });
});

describe("writeMetadata and listRuns", () => {
  it("writes the sidecar whole and leaves no temp file behind", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "run.json");

    writeMetadata(file, metadata());

    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(metadata());
    expect(fs.readdirSync(dir)).toEqual(["run.json"]);
  });

  it("lists sidecars newest first and skips malformed ones", () => {
    const dir = makeTempDir();
    writeMetadata(
      path.join(dir, "old.json"),
      metadata({ id: "old", startedAt: "2026-09-07T09:00:00.000Z" }),
    );
    writeMetadata(
      path.join(dir, "new.json"),
      metadata({ id: "new", startedAt: "2026-09-07T11:00:00.000Z" }),
    );
    fs.writeFileSync(path.join(dir, "broken.json"), "{not json", "utf8");
    fs.writeFileSync(path.join(dir, "array.json"), "[]", "utf8");
    fs.writeFileSync(path.join(dir, "journal.jsonl"), "{}\n", "utf8");

    expect(listRuns(dir).map((run) => run.id)).toEqual(["new", "old"]);
    expect(listRuns(path.join(dir, "missing"))).toEqual([]);
  });
});

describe("appendJournal and readJournal", () => {
  it("appends one JSON line per event and reads them back in order", () => {
    const file = path.join(makeTempDir(), "run.jsonl");

    appendJournal(file, {
      type: "run_start",
      at: "t0",
      name: "review",
      args: { base: "main" },
      phases: ["Scope"],
    });
    appendJournal(file, { type: "phase_start", at: "t1", title: "Scope" });

    expect(fs.readFileSync(file, "utf8").split("\n")).toHaveLength(3);
    expect(readJournal(file).map((event) => event.type)).toEqual([
      "run_start",
      "phase_start",
    ]);
  });

  it("skips a partial line and reads a missing file as empty", () => {
    const file = path.join(makeTempDir(), "run.jsonl");
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: "log", at: "t", message: "hi" })}\n{"type":"pha`,
      "utf8",
    );

    expect(readJournal(file).map((event) => event.type)).toEqual(["log"]);
    expect(readJournal(path.join(file, "..", "nope.jsonl"))).toEqual([]);
  });
});
