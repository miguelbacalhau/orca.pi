import { Buffer } from "node:buffer";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAgentPaths,
  listAgents,
  subagentsDir,
  writeMetadata,
} from "../../../src/core/subagents/store.ts";
import type { AgentMetadata } from "../../../src/core/subagents/types.ts";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-store-"));
  tempDirs.push(dir);
  return dir;
}

function metadata(overrides: Partial<AgentMetadata> = {}): AgentMetadata {
  return {
    id: "20260830-140509-my-agent-abc123",
    name: "My Agent",
    description: "Does a thing",
    pid: 1234,
    model: "anthropic/claude-x",
    cwd: "/some/project",
    status: "running",
    startedAt: "2026-08-30T14:05:09.000Z",
    ...overrides,
  };
}

function writeSidecar(dir: string, file: string, contents: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), contents, "utf8");
}

afterEach(() => {
  seededSuffixes.length = 0;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("createAgentPaths", () => {
  const fixedNow = new Date(Date.UTC(2026, 7, 30, 14, 5, 9));

  it.each([
    ["My Agent", "my-agent"],
    ["  Weird!! Name__42  ", "weird-name-42"],
    ["!!!", "agent"],
  ])(
    "builds a timestamped id for %j and the paired .txt/.json paths",
    (name, slug) => {
      const dir = makeTempDir();

      const paths = createAgentPaths(dir, name, fixedNow);

      expect(paths.id).toMatch(
        new RegExp(`^20260830-140509-${slug}-[0-9a-f]{6}$`),
      );
      expect(paths.outputFile).toBe(path.join(dir, `${paths.id}.txt`));
      expect(paths.metadataFile).toBe(path.join(dir, `${paths.id}.json`));
    },
  );

  it("reserves the output file and draws another suffix when the candidate id is already reserved", () => {
    const dir = subagentsDir(makeTempDir());
    seededSuffixes.push("aaaaaa", "aaaaaa", "bbbbbb");

    const first = createAgentPaths(dir, "My Agent", fixedNow);
    const second = createAgentPaths(dir, "My Agent", fixedNow);

    expect(first.id).toBe("20260830-140509-my-agent-aaaaaa");
    expect(second.id).toBe("20260830-140509-my-agent-bbbbbb");
    expect(fs.readFileSync(first.outputFile, "utf8")).toBe("");
    expect(fs.readFileSync(second.outputFile, "utf8")).toBe("");
  });

  it("draws another suffix when a sidecar already owns the candidate id", () => {
    const dir = makeTempDir();
    writeMetadata(
      path.join(dir, "20260830-140509-my-agent-aaaaaa.json"),
      metadata({ id: "20260830-140509-my-agent-aaaaaa" }),
    );
    seededSuffixes.push("aaaaaa", "bbbbbb");

    const paths = createAgentPaths(dir, "My Agent", fixedNow);

    expect(paths.id).toBe("20260830-140509-my-agent-bbbbbb");
  });

  it("throws instead of reusing an id when every attempt collides", () => {
    const dir = makeTempDir();
    seededSuffixes.push(...Array<string>(9).fill("aaaaaa"));
    const taken = createAgentPaths(dir, "My Agent", fixedNow);

    expect(() => createAgentPaths(dir, "My Agent", fixedNow)).toThrow(
      /could not allocate a free subagent id/,
    );
    expect(fs.readFileSync(taken.outputFile, "utf8")).toBe("");
  });
});

describe("writeMetadata", () => {
  it("round-trips a sidecar, creating the directory, and rewrites it whole on the terminal transition", () => {
    const tmp = makeTempDir();
    const dir = subagentsDir(tmp);
    const { metadataFile } = createAgentPaths(dir, "My Agent");
    const running = metadata({ cwd: tmp });

    writeMetadata(metadataFile, running);
    expect(JSON.parse(fs.readFileSync(metadataFile, "utf8"))).toEqual(running);

    const finished = metadata({
      cwd: tmp,
      status: "completed",
      endedAt: "2026-08-30T14:07:00.000Z",
    });
    writeMetadata(metadataFile, finished);
    expect(JSON.parse(fs.readFileSync(metadataFile, "utf8"))).toEqual(finished);
  });

  it("replaces the sidecar by rename, never truncating it in place or leaving temp files", () => {
    const dir = makeTempDir();
    const metadataFile = path.join(dir, "agent.json");
    const running = metadata();
    writeMetadata(metadataFile, running);

    // A reader that opened the sidecar before the rewrite keeps seeing the
    // whole previous version: the rewrite swapped a new file in, so no reader
    // can ever observe a truncated sidecar.
    const openedBefore = fs.openSync(metadataFile, "r");
    writeMetadata(metadataFile, metadata({ status: "completed" }));
    const heldContents = fs.readFileSync(openedBefore, "utf8");
    fs.closeSync(openedBefore);

    expect(JSON.parse(heldContents)).toEqual(running);
    expect(fs.readdirSync(dir)).toEqual(["agent.json"]);
  });
});

describe("listAgents", () => {
  it("returns sidecars newest first", () => {
    const dir = makeTempDir();
    const middle = metadata({
      id: "middle",
      startedAt: "2026-08-30T10:00:00.000Z",
    });
    const newest = metadata({
      id: "newest",
      startedAt: "2026-08-30T12:00:00.000Z",
    });
    const oldest = metadata({
      id: "oldest",
      startedAt: "2026-08-29T12:00:00.000Z",
    });
    for (const meta of [middle, newest, oldest]) {
      writeMetadata(path.join(dir, `${meta.id}.json`), meta);
    }

    expect(listAgents(dir).map((meta) => meta.id)).toEqual([
      "newest",
      "middle",
      "oldest",
    ]);
  });

  it("skips unparseable and non-object sidecars, ignores other files, and reads a missing directory as empty", () => {
    const dir = makeTempDir();
    const valid = metadata({ id: "valid" });
    writeMetadata(path.join(dir, "valid.json"), valid);
    writeSidecar(dir, "broken.json", "{not json");
    writeSidecar(dir, "array.json", "[1,2]");
    writeSidecar(dir, "notes.txt", "not a sidecar");

    expect(listAgents(dir)).toEqual([valid]);
    expect(listAgents(path.join(dir, "never-created"))).toEqual([]);
  });

  it("skips each object that is not a sidecar's shape, keeping the rest", () => {
    const dir = makeTempDir();
    const valid = metadata({ id: "valid" });
    writeMetadata(path.join(dir, "valid.json"), valid);
    const { status: _status, ...statusless } = metadata({ id: "statusless" });
    const { cwd: _cwd, ...cwdless } = metadata({ id: "cwdless" });
    for (const [file, value] of Object.entries({
      "empty.json": {},
      "statusless.json": statusless,
      "cwdless.json": cwdless,
      "status.json": { ...metadata({ id: "status" }), status: "exploded" },
      "pid.json": { ...metadata({ id: "pid" }), pid: "42" },
      "workflow.json": { ...metadata({ id: "workflow" }), workflow: "run" },
    }))
      writeSidecar(dir, file, JSON.stringify(value));

    expect(listAgents(dir)).toEqual([valid]);
  });
});
