import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  prepareSession,
  removeSessionDir,
  removeSessionFile,
  sessionDirFor,
} from "../../../src/session/worktrees/session.ts";
import { createAgentDir } from "../../core/worktree/fixture.ts";

let agent: ReturnType<typeof createAgentDir>;

beforeEach(() => {
  agent = createAgentDir();
});

afterEach(() => {
  agent.cleanup();
});

const readHeader = (file: string): { cwd: string; parentSession?: string } =>
  JSON.parse(fs.readFileSync(file, "utf8").split("\n")[0] ?? "");

describe("sessionDirFor", () => {
  it("encodes the cwd the way pi's SessionManager does", () => {
    const cwd = "/Users/x/dev/repo/main";
    const expected = SessionManager.create(
      cwd,
      sessionDirFor(cwd, agent.dir),
    ).getSessionDir();
    expect(sessionDirFor(cwd, agent.dir)).toBe(expected);
    expect(path.basename(sessionDirFor(cwd, agent.dir))).toBe(
      "--Users-x-dev-repo-main--",
    );
    expect(
      sessionDirFor(cwd, agent.dir).startsWith(
        path.join(agent.dir, "sessions"),
      ),
    ).toBe(true);
  });
});

describe("prepareSession", () => {
  it("opens a fresh session with a header alone when there is no conversation and no discuss mode", () => {
    const { file } = prepareSession(
      { getSessionFile: () => undefined },
      path.join(agent.dir, "dst"),
      agent.dir,
    );
    expect(SessionManager.open(file).getEntries()).toEqual([]);
  });

  it("forks a session that has a file, header cwd set to the target", () => {
    const sourceCwd = path.join(agent.dir, "src");
    const targetCwd = path.join(agent.dir, "dst");
    const sourceDir = sessionDirFor(sourceCwd, agent.dir);
    fs.mkdirSync(sourceDir, { recursive: true });
    const sourceFile = path.join(
      sourceDir,
      "2026-01-01T00-00-00-000Z_abc.jsonl",
    );
    fs.writeFileSync(
      sourceFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "abc",
          timestamp: "t",
          cwd: sourceCwd,
        }),
        JSON.stringify({
          type: "custom",
          id: "e1",
          parentId: null,
          timestamp: "t",
          customType: "x",
        }),
        "",
      ].join("\n"),
    );

    const prepared = prepareSession(
      { getSessionFile: () => sourceFile },
      targetCwd,
      agent.dir,
    );
    expect(prepared.forkedFrom).toBe(sourceFile);
    expect(path.dirname(prepared.file)).toBe(
      sessionDirFor(targetCwd, agent.dir),
    );
    expect(readHeader(prepared.file)).toMatchObject({
      cwd: targetCwd,
      parentSession: sourceFile,
    });
    // The entry survived the fork.
    expect(
      fs.readFileSync(prepared.file, "utf8").split("\n").filter(Boolean),
    ).toHaveLength(2);
    expect(fs.existsSync(sourceFile)).toBe(true);
  });

  it("creates a header-only file when the session has no file on disk", () => {
    const targetCwd = path.join(agent.dir, "dst");
    const notYetWritten = path.join(agent.dir, "never-flushed.jsonl");
    for (const getSessionFile of [() => undefined, () => notYetWritten]) {
      const prepared = prepareSession({ getSessionFile }, targetCwd, agent.dir);
      expect(prepared.forkedFrom).toBeUndefined();
      expect(readHeader(prepared.file).cwd).toBe(targetCwd);
      // pi opens the file by its header, so the cwd it resolves is the target.
      expect(SessionManager.open(prepared.file).getCwd()).toBe(targetCwd);
    }
  });
});

describe("removeSessionFile and removeSessionDir", () => {
  it("delete what exists and ignore what does not", () => {
    const cwd = path.join(agent.dir, "wt");
    const dir = sessionDirFor(cwd, agent.dir);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "a.jsonl");
    fs.writeFileSync(file, "x\n");
    removeSessionFile(file);
    expect(fs.existsSync(file)).toBe(false);
    removeSessionFile(file);
    fs.writeFileSync(file, "x\n");
    removeSessionDir(cwd, agent.dir);
    expect(fs.existsSync(dir)).toBe(false);
    removeSessionDir(cwd, agent.dir);
  });
});
