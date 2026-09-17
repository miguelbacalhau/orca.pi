import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import type { ModeContext, ModeDefinition } from "../modal/api.ts";
import { refreshWorktrees, type WorktreeSnapshot } from "../worktree/api.ts";
import { renderPanel } from "./panel.ts";

export { renderPanel } from "./panel.ts";

/** How many commits the log section shows. */
const LOG_DEPTH = 10;

/** Everything the panel draws, read in one go when the mode opens or refreshes. */
export interface GitPanel {
  snapshot: WorktreeSnapshot | undefined;
  /** `git status --porcelain` lines of the active worktree. */
  status: string[];
  /** `git log --oneline` lines of the active worktree. */
  log: string[];
}

/**
 * What the mode needs from the world: a panel reader and a way to send a
 * `/worktree …` line into the session. A mode only holds the plain
 * `ExtensionContext`, which cannot send user messages, and the modal
 * registry outlives this module's evaluation (a worktree switch re-imports
 * every extension), so the registered mode reads a live host from a
 * `globalThis` anchor instead of closing over a `pi` that goes stale.
 */
export interface GitModeHost {
  readPanel(cwd: string): Promise<GitPanel>;
  dispatch(line: string): void;
}

const HOST_KEY: unique symbol = Symbol.for("orca.pi/git-host");

export function installGitModeHost(pi: ExtensionAPI): void {
  const holder = globalThis as Record<symbol, GitModeHost | undefined>;
  holder[HOST_KEY] = {
    readPanel: (cwd) => readPanel(pi, cwd),
    dispatch: (line) => {
      pi.sendUserMessage(line, { expandPromptTemplates: true });
    },
  };
}

export function gitModeHost(): GitModeHost {
  const host = (globalThis as Record<symbol, GitModeHost | undefined>)[
    HOST_KEY
  ];
  if (host === undefined) {
    throw new Error("git mode host is not installed");
  }
  return host;
}

async function gitLines(
  pi: ExtensionAPI,
  cwd: string,
  args: string[],
): Promise<string[]> {
  const result = await pi.exec("git", args, { cwd });
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || `git ${args.join(" ")} failed`);
  }
  const text = result.stdout.trimEnd();
  return text === "" ? [] : text.split("\n");
}

/** Probe unborn HEAD explicitly; failures from a real log always propagate. */
async function gitLog(pi: ExtensionAPI, cwd: string): Promise<string[]> {
  const head = await pi.exec(
    "git",
    ["rev-parse", "--verify", "--quiet", "HEAD"],
    { cwd },
  );
  if (head.code === 0) {
    return gitLines(pi, cwd, ["log", "--oneline", `-${LOG_DEPTH}`]);
  }
  if (head.code === 1) {
    const branch = await pi.exec("git", ["symbolic-ref", "--quiet", "HEAD"], {
      cwd,
    });
    if (branch.code === 0 && branch.stdout.trim().startsWith("refs/heads/")) {
      const ref = await pi.exec(
        "git",
        ["show-ref", "--verify", "--quiet", branch.stdout.trim()],
        { cwd },
      );
      if (ref.code === 1) return [];
    }
  }
  throw new Error(head.stderr.trim() || "git could not resolve HEAD");
}

/** Reads the snapshot through the module's api and the two per-worktree lists itself. */
export async function readPanel(
  pi: ExtensionAPI,
  cwd: string,
): Promise<GitPanel> {
  const snapshot = await refreshWorktrees(pi, cwd);
  if (snapshot?.active === undefined) {
    return { snapshot, status: [], log: [] };
  }
  const [status, log] = await Promise.all([
    gitLines(pi, snapshot.active, ["status", "--porcelain"]),
    gitLog(pi, snapshot.active),
  ]);
  return { snapshot, status, log };
}

/**
 * The `git` mode: entered with `g` from normal mode, it shows the panel above
 * the input and turns keys into `/worktree …` dispatches. The
 * panel is read when the mode opens and on `r`; every action pops back to
 * normal so the command's own notifications are visible. It never runs git
 * itself: the host does.
 */
export function createGitMode(
  getHost: () => GitModeHost = gitModeHost,
): ModeDefinition & { reset(): void } {
  let panel: GitPanel | undefined;
  let focused = false;
  let selectedPath: string | undefined;
  let request = 0;

  // Also called by session_start: the registry outlives the editor and host.
  const reset = (): void => {
    request++;
    panel = undefined;
    focused = false;
    selectedPath = undefined;
  };

  /** Only the newest read in this visit and session may touch the view. */
  const load = (mode: ModeContext): void => {
    const current = ++request;
    const host = getHost();
    const isCurrent = () => current === request && host === getHost();
    panel = undefined;
    mode.requestRender();
    host
      .readPanel(mode.ctx.cwd)
      .then((next) => {
        if (!isCurrent()) return;
        panel = next;
        // Read the live selection: Escape or w may have changed it while waiting.
        if (
          !next.snapshot?.entries.some((entry) => entry.path === selectedPath)
        ) {
          selectedPath = undefined;
        }
        mode.requestRender();
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        mode.ctx.ui.notify(String(error), "error");
        mode.switchTo("normal");
      });
  };

  const highlighted = () =>
    focused
      ? panel?.snapshot?.entries.find((entry) => entry.path === selectedPath)
      : undefined;
  const activeName = () => {
    const active = panel?.snapshot?.active;
    return active === undefined ? undefined : path.basename(active);
  };

  return {
    name: "git",
    entryKey: "g",
    color: "accent",
    reset,
    onEnter: (mode) => {
      reset();
      load(mode);
    },
    onExit: reset,
    onEscape: (mode) => {
      if (!focused) return false;
      focused = false;
      selectedPath = undefined;
      mode.requestRender();
      return true;
    },
    handleInput(data, mode) {
      const entries = panel?.snapshot?.entries ?? [];
      const act = (line: string): void => {
        getHost().dispatch(line);
        mode.switchTo("normal");
      };
      if (data === "w") {
        focused = true;
        selectedPath =
          entries.find((entry) => entry.path === panel?.snapshot?.active)
            ?.path ?? entries[0]?.path;
        mode.requestRender();
        return;
      }
      const down = data === "j" || matchesKey(data, "down");
      const up = data === "k" || matchesKey(data, "up");
      if (down || up) {
        if (!focused || entries.length === 0) return;
        const cursor = entries.findIndex(
          (entry) => entry.path === selectedPath,
        );
        const next =
          cursor < 0
            ? down
              ? 0
              : entries.length - 1
            : (cursor + (down ? 1 : -1) + entries.length) % entries.length;
        selectedPath = entries[next]?.path;
        mode.requestRender();
        return;
      }
      if (data === "r") {
        load(mode);
        return;
      }
      if (data === "c") {
        act("/commit");
        return;
      }
      if (data === "a") {
        mode.switchTo("normal");
        void mode.ctx.ui.input("Add worktree", "branch name").then((branch) => {
          const name = branch?.trim();
          if (name !== undefined && name !== "") {
            getHost().dispatch(`/worktree add ${name}`);
          }
        });
        return;
      }
      const entry = highlighted();
      if (entry === undefined) return;
      if (matchesKey(data, "enter")) {
        act(`/worktree switch ${entry.name}`);
      } else if (data === "d") {
        act(`/worktree default ${entry.name}`);
      } else if (data === "x") {
        act(`/worktree remove ${entry.name}`);
      } else if (data === "m") {
        const into = activeName();
        act(
          into === undefined
            ? `/worktree merge ${entry.name}`
            : `/worktree merge ${entry.name} into ${into}`,
        );
      }
      // Anything else is swallowed; Escape uses the separate modal hook.
    },
    renderAbove(width, theme) {
      return renderPanel(panel, { focused, selectedPath }, width, theme);
    },
  };
}
