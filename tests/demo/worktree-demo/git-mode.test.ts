import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeContext } from "../../../core/modal/api.ts";
import type { WorktreeSnapshot } from "../../../core/worktree/api.ts";
import {
  createGitMode,
  type GitModeHost,
  type GitPanel,
  gitModeHost,
  renderPanel,
} from "../../../demo/worktree-demo/git-mode.ts";

const HOST_KEY = Symbol.for("orca.pi/worktree-demo-git-host");

const theme = {
  fg: (_color: string, text: string) => text,
} as unknown as Theme;

const entry = (p: string, branch: string | undefined) => ({
  path: p,
  name: p.slice(p.lastIndexOf("/") + 1),
  head: "abc",
  branch,
  locked: false,
  lockedReason: undefined,
});

const snapshot: WorktreeSnapshot = {
  root: "/r",
  commonDir: "/r/.bare",
  active: "/r/feature-x",
  default: "/r/main",
  entries: [entry("/r/main", "main"), entry("/r/feature-x", "feature/x")],
};

const panel: GitPanel = {
  snapshot,
  status: [" M a.ts", "?? b.ts"],
  log: ["abc1234 feat: one", "def5678 fix: two"],
};

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[HOST_KEY];
});

describe("renderPanel", () => {
  it("draws worktrees beside status, then the log, with the cursor row marked", () => {
    const lines = renderPanel(panel, 1, 80, theme);
    expect(lines[0]).toMatch(/^Worktrees\s+Status \(feature-x\)$/);
    expect(lines[1]).toMatch(/^ {2}main\s+main\s+default\s+ M a\.ts$/);
    expect(lines[2]).toMatch(/^› feature-x\s+feature\/x\s+\?\? b\.ts$/);
    expect(lines[3]).toBe("");
    expect(lines[4]).toBe("Log (feature-x)");
    expect(lines.slice(5, 7)).toEqual(panel.log);
    expect(lines.at(-1)).toContain("enter switch");
  });

  it("says clean, loading, and no layout", () => {
    expect(renderPanel({ ...panel, status: [] }, 0, 80, theme)[1]).toMatch(
      /clean$/,
    );
    expect(renderPanel(undefined, 0, 80, theme)).toEqual(["loading…"]);
    expect(
      renderPanel({ snapshot: undefined, status: [], log: [] }, 0, 80, theme),
    ).toEqual(["not in a bare-repo worktree layout"]);
  });

  it("elides a long status list", () => {
    const status = Array.from({ length: 15 }, (_, i) => ` M f${i}.ts`);
    const lines = renderPanel({ ...panel, status }, 0, 80, theme);
    expect(lines.some((line) => line.endsWith("… 3 more"))).toBe(true);
  });
});

describe("git mode", () => {
  function fakeHost(): GitModeHost & { dispatched: string[] } {
    const dispatched: string[] = [];
    return {
      dispatched,
      readPanel: async () => panel,
      dispatch: (line) => {
        dispatched.push(line);
      },
    };
  }

  function fakeMode() {
    const switched: string[] = [];
    const notify = vi.fn();
    const input = vi.fn(async () => "topic/new");
    const mode: ModeContext = {
      ctx: {
        cwd: "/r/feature-x",
        ui: { notify, input },
      } as unknown as ExtensionContext,
      switchTo: (name) => {
        switched.push(name);
      },
      passthrough: () => {},
      requestRender: () => {},
      submit: () => {},
      autocomplete: undefined,
    };
    return { mode, switched, notify, input };
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("registers under g, loads the panel on enter, and moves the cursor", async () => {
    const host = fakeHost();
    const def = createGitMode(() => host);
    expect(def.name).toBe("git");
    expect(def.entryKey).toBe("g");
    const { mode } = fakeMode();
    expect(def.render?.(80, theme)).toEqual(["loading…"]);
    def.onEnter?.(mode);
    await flush();
    // The cursor starts on the active worktree.
    expect(def.render?.(80, theme)[2]).toMatch(/^› feature-x/);
    def.handleInput("j", mode);
    expect(def.render?.(80, theme)[1]).toMatch(/^› main/);
    def.handleInput("j", mode);
    expect(def.render?.(80, theme)[2]).toMatch(/^› feature-x/);
    def.handleInput("k", mode);
    expect(def.render?.(80, theme)[1]).toMatch(/^› main/);
    // A refresh keeps the cursor where it is.
    def.handleInput("r", mode);
    await flush();
    expect(def.render?.(80, theme)[1]).toMatch(/^› main/);
  });

  it("dispatches /worktree lines for the highlighted entry and pops to normal", async () => {
    const host = fakeHost();
    const def = createGitMode(() => host);
    const { mode, switched } = fakeMode();
    def.onEnter?.(mode);
    await flush();
    def.handleInput("k", mode); // onto main
    def.handleInput("\r", mode);
    def.handleInput("d", mode);
    def.handleInput("x", mode);
    def.handleInput("m", mode);
    def.handleInput("c", mode);
    expect(host.dispatched).toEqual([
      "/worktree switch main",
      "/worktree default main",
      "/worktree remove main",
      "/worktree merge main into feature-x",
      "/commit",
    ]);
    expect(switched).toEqual([
      "normal",
      "normal",
      "normal",
      "normal",
      "normal",
    ]);
  });

  it("asks for a branch name on a and dispatches add", async () => {
    const host = fakeHost();
    const def = createGitMode(() => host);
    const { mode, input, switched } = fakeMode();
    def.onEnter?.(mode);
    await flush();
    def.handleInput("a", mode);
    await flush();
    expect(input).toHaveBeenCalledWith("Add worktree", "branch name");
    expect(host.dispatched).toEqual(["/worktree add topic/new"]);
    expect(switched).toEqual(["normal"]);
  });

  it("ignores actions before the panel loaded and swallows other keys", async () => {
    const host = fakeHost();
    const def = createGitMode(() => host);
    const { mode, switched } = fakeMode();
    def.handleInput("\r", mode);
    def.handleInput("z", mode);
    expect(host.dispatched).toEqual([]);
    expect(switched).toEqual([]);
  });

  it("reports a failed read and leaves the mode", async () => {
    const def = createGitMode(() => ({
      readPanel: async () => {
        throw new Error("boom");
      },
      dispatch: () => {},
    }));
    const { mode, switched, notify } = fakeMode();
    def.onEnter?.(mode);
    await flush();
    expect(notify).toHaveBeenCalledWith("Error: boom", "error");
    expect(switched).toEqual(["normal"]);
  });

  it("throws when no host is installed", () => {
    expect(() => gitModeHost()).toThrow(/not installed/);
  });
});
