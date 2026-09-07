import * as path from "node:path";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import type { ModeContext, ModeDefinition } from "../../core/modal/api.ts";
import {
  refreshWorktrees,
  type WorktreeSnapshot,
} from "../../core/worktree/api.ts";

/** How many commits the log section shows. */
const LOG_DEPTH = 10;
/** How many status lines the status column shows before eliding. */
const STATUS_DEPTH = 12;
/** Share of the width the worktree column takes. */
const WORKTREE_COLUMN = 0.6;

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
 * registry outlives this harness's evaluation (a worktree switch re-imports
 * every extension), so the registered mode reads a live host from a
 * `globalThis` anchor instead of closing over a `pi` that goes stale.
 */
export interface GitModeHost {
  readPanel(cwd: string): Promise<GitPanel>;
  dispatch(line: string): void;
}

const HOST_KEY: unique symbol = Symbol.for("orca.pi/worktree-demo-git-host");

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
    gitLines(pi, snapshot.active, ["log", "--oneline", `-${LOG_DEPTH}`]),
  ]);
  return { snapshot, status, log };
}

function padTo(text: string, width: number): string {
  return text.length >= width ? text.slice(0, width) : text.padEnd(width);
}

/**
 * The panel's lines for `width` columns: worktrees on the left with the
 * cursor row marked, the active worktree's status on the right, and its
 * log below. Pure, so it is unit-tested on fixed panels.
 */
export function renderPanel(
  panel: GitPanel | undefined,
  cursor: number,
  width: number,
  theme: Theme,
): string[] {
  if (panel === undefined) return ["loading…"];
  const { snapshot } = panel;
  if (snapshot === undefined) return ["not in a bare-repo worktree layout"];

  const leftWidth = Math.max(20, Math.floor(width * WORKTREE_COLUMN));
  const activeName =
    snapshot.active === undefined ? undefined : path.basename(snapshot.active);
  const status =
    panel.status.length === 0
      ? [snapshot.active === undefined ? "" : "clean"]
      : panel.status.length > STATUS_DEPTH
        ? [
            ...panel.status.slice(0, STATUS_DEPTH),
            `… ${panel.status.length - STATUS_DEPTH} more`,
          ]
        : panel.status;

  const nameWidth = Math.max(4, ...snapshot.entries.map((e) => e.name.length));
  const left = snapshot.entries.map((entry, index) => {
    const marker = index === cursor ? "›" : " ";
    const branch = entry.branch ?? "(detached)";
    const tag = entry.path === snapshot.default ? "default" : "";
    return `${marker} ${padTo(entry.name, nameWidth)}  ${padTo(branch, 16)} ${tag}`;
  });

  const rows = Math.max(left.length, status.length);
  const lines = [
    `${padTo(theme.fg("dim", "Worktrees"), leftWidth + theme.fg("dim", "").length)}Status${activeName === undefined ? "" : ` (${activeName})`}`,
  ];
  for (let i = 0; i < rows; i++) {
    const l = padTo(left[i] ?? "", leftWidth);
    const r = status[i] ?? "";
    const line = `${l}${r}`;
    lines.push(
      i === cursor && i < left.length ? theme.fg("accent", line) : line,
    );
  }
  lines.push("");
  lines.push(
    theme.fg("dim", `Log${activeName === undefined ? "" : ` (${activeName})`}`),
  );
  lines.push(...(panel.log.length === 0 ? ["(no commits)"] : panel.log));
  lines.push("");
  lines.push(
    theme.fg(
      "dim",
      "j/k move  enter switch  d default  a add  x remove  m merge into active  c commit  r refresh  esc back",
    ),
  );
  return lines;
}

/**
 * The `git` mode: entered with `g` from normal mode, it replaces the input
 * region with the panel and turns keys into `/worktree …` dispatches. The
 * panel is read when the mode opens and on `r`; every action pops back to
 * normal so the command's own notifications are visible. It never runs git
 * itself: the host does.
 */
export function createGitMode(
  getHost: () => GitModeHost = gitModeHost,
): ModeDefinition {
  let panel: GitPanel | undefined;
  let cursor = 0;

  /** Reads the panel; on entry the cursor starts on the active worktree. */
  const load = (mode: ModeContext, entering = false): void => {
    panel = undefined;
    mode.requestRender();
    getHost()
      .readPanel(mode.ctx.cwd)
      .then((next) => {
        panel = next;
        const entries = next.snapshot?.entries ?? [];
        const active = entries.findIndex(
          (e) => e.path === next.snapshot?.active,
        );
        cursor =
          entering && active >= 0
            ? active
            : Math.min(cursor, Math.max(0, entries.length - 1));
        mode.requestRender();
      })
      .catch((error: unknown) => {
        mode.ctx.ui.notify(String(error), "error");
        mode.switchTo("normal");
      });
  };

  const highlighted = () => panel?.snapshot?.entries[cursor];
  const activeName = () => {
    const active = panel?.snapshot?.active;
    return active === undefined ? undefined : path.basename(active);
  };

  return {
    name: "git",
    entryKey: "g",
    color: "accent",
    onEnter: (mode) => load(mode, true),
    handleInput(data, mode) {
      const entries = panel?.snapshot?.entries ?? [];
      const act = (line: string): void => {
        getHost().dispatch(line);
        mode.switchTo("normal");
      };
      if (data === "j" || matchesKey(data, "down")) {
        if (entries.length > 0) cursor = (cursor + 1) % entries.length;
        mode.requestRender();
        return;
      }
      if (data === "k" || matchesKey(data, "up")) {
        if (entries.length > 0)
          cursor = (cursor - 1 + entries.length) % entries.length;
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
      // Anything else is swallowed; Esc never reaches a mode.
    },
    render(width, theme) {
      return renderPanel(panel, cursor, width, theme);
    },
  };
}
