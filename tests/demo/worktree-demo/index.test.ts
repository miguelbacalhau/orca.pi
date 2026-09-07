import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { sessionDirFor } from "../../../core/worktree/api.ts";
import worktreeDemoExtension, {
  statusLine,
} from "../../../demo/worktree-demo/index.ts";
import {
  cleanupScratchRepo,
  createScratchRepo,
} from "../../../demo/worktree-demo/scratch.ts";

const REGISTRY_KEY = Symbol.for("orca.pi/modal-registry");

describe("worktree-demo extension entry", () => {
  it("registers the demo command, a session_start hook, and the git mode", () => {
    delete (globalThis as Record<symbol, unknown>)[REGISTRY_KEY];
    const calls: Array<[string, string]> = [];
    const pi = {
      registerCommand: (name: string) => {
        calls.push(["registerCommand", name]);
      },
      on: (event: string) => {
        calls.push(["on", event]);
      },
    } as unknown as ExtensionAPI;

    worktreeDemoExtension(pi);

    expect(calls).toEqual([
      ["registerCommand", "worktree-demo"],
      ["on", "session_start"],
    ]);
    const registry = (
      globalThis as Record<symbol, { modes: Map<string, unknown> } | undefined>
    )[REGISTRY_KEY];
    expect(registry?.modes.has("git")).toBe(true);
    // A second wiring in the same process must not throw on the kept mode.
    expect(() => worktreeDemoExtension(pi)).not.toThrow();
  });
});

describe("statusLine", () => {
  const entry = (p: string, branch: string) => ({
    path: p,
    name: path.basename(p),
    head: "abc",
    branch,
    locked: false,
    lockedReason: undefined,
  });
  const base = {
    root: "/r",
    commonDir: "/r/.bare",
    entries: [entry("/r/main", "main"), entry("/r/feature-x", "feature/x")],
  };

  it("covers no layout, the bare root, the default, and a non-default worktree", () => {
    expect(statusLine(undefined)).toBe("⎇ not in a bare-repo worktree layout");
    expect(statusLine({ ...base, active: undefined, default: "/r/main" })).toBe(
      "⎇ at the bare root",
    );
    expect(statusLine({ ...base, active: "/r/main", default: "/r/main" })).toBe(
      "⎇ main  ·  default  ·  2 worktrees",
    );
    expect(
      statusLine({ ...base, active: "/r/feature-x", default: "/r/main" }),
    ).toBe("⎇ feature-x  ·  feature/x  ·  default: main  ·  2 worktrees");
    expect(
      statusLine({ ...base, active: "/r/feature-x", default: undefined }),
    ).toBe("⎇ feature-x  ·  feature/x  ·  2 worktrees");
  });
});

describe("scratch repository", () => {
  it("builds the three-worktree layout and cleans up its sessions", () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-demo-agent-"));
    const scratch = createScratchRepo();
    try {
      expect(fs.readFileSync(path.join(scratch.root, ".git"), "utf8")).toBe(
        "gitdir: ./.bare\n",
      );
      for (const dir of Object.values(scratch.worktrees)) {
        expect(fs.existsSync(path.join(dir, "greeting.txt")), dir).toBe(true);
      }
      const sessionDir = sessionDirFor(scratch.worktrees.greeting, agentDir);
      fs.mkdirSync(sessionDir, { recursive: true });
      const removed = cleanupScratchRepo(scratch.root, agentDir);
      expect(removed).toEqual([sessionDir, scratch.root]);
      expect(fs.existsSync(scratch.root)).toBe(false);
      expect(fs.existsSync(sessionDir)).toBe(false);
    } finally {
      fs.rmSync(scratch.root, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
