import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import {
  aheadOfPullRequests,
  type PullRequestDetail,
} from "../../core/github/api.ts";
import {
  createScreenMode,
  currentRoom,
  type ModeContext,
  type ModeDefinition,
  type Screen,
  type ScreenStack,
} from "../../core/modal/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import {
  locateRepo,
  readSnapshot,
  type WorktreeSnapshot,
} from "../../core/worktree/api.ts";
import { ensureDetail, refreshIndex } from "../../session/github/api.ts";
import { refreshWorktrees, worktrees } from "../../session/worktrees/api.ts";
import {
  ACCENT,
  type Focus,
  type PanelView,
  type PullRequestIndex,
  renderOverview,
  renderReview,
  subjectPullRequest,
} from "./panel.ts";

export {
  type Focus,
  type PanelView,
  type PullRequestIndex,
  pullRequestOf,
  renderOverview,
  renderReview,
  subjectPullRequest,
} from "./panel.ts";

/** How many commits are read for the log; the screen shows as many as fit. */
const LOG_DEPTH = 100;

/**
 * How long the cursor must sit still before the highlighted row's pull
 * request is fetched. Holding `j` down the list must cost one call, not one
 * per row, and the previous call is aborted rather than merely ignored.
 */
const WARM_DELAY_MS = 200;

/** Everything the panel draws, read in one go when the mode opens or refreshes. */
export interface GitPanel {
  snapshot: WorktreeSnapshot | undefined;
  /** `git status --porcelain` lines of the active worktree. */
  status: string[];
  /** `git log --oneline` lines of the active worktree. */
  log: string[];
}

/**
 * What the mode needs from the world: the local reader, the two GitHub
 * readers, and a way to send a `/git worktree …` or `/git pr …` line into the
 * session. A mode only holds the plain `ExtensionContext`, which cannot send
 * user messages, and the modal registry outlives this module's evaluation (a
 * worktree switch re-imports every extension), so the registered mode reads
 * a live host from a `globalThis` anchor instead of closing over a `pi` that
 * goes stale.
 */
export interface GitModeHost {
  /** `visiting`: `cwd` is the objective's the user is in, not this session's. */
  readPanel(cwd: string, visiting: boolean): Promise<GitPanel>;
  /** Undefined when GitHub is unavailable; the panel then draws without it. */
  readPullRequests(opts?: {
    force?: boolean;
  }): Promise<PullRequestIndex | undefined>;
  readDetail(
    number: number,
    signal: AbortSignal,
    opts?: { force?: boolean },
  ): Promise<PullRequestDetail | undefined>;
  dispatch(line: string): void;
}

const HOST_KEY: unique symbol = Symbol.for("orca.pi/git-host");

export function installGitModeHost(pi: ExtensionAPI): void {
  const holder = globalThis as Record<symbol, GitModeHost | undefined>;
  holder[HOST_KEY] = {
    readPanel: (cwd, visiting) => readPanel(pi, cwd, visiting),
    readPullRequests: (opts) => readPullRequests(pi, worktrees.get(), opts),
    readDetail: async (number, signal, opts) => {
      const snapshot = worktrees.get();
      return snapshot === undefined
        ? undefined
        : ensureDetail(pi, snapshot.commonDir, number, { ...opts, signal });
    },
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
    // A user's `color.ui=always` would otherwise color the subjects.
    return gitLines(pi, cwd, [
      "log",
      "--oneline",
      "--no-color",
      `-${LOG_DEPTH}`,
    ]);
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

/**
 * Reads the snapshot through the module's api and the two per-worktree lists
 * itself. Local git only: the panel must draw before anything has spoken to
 * GitHub, so the index arrives separately through `readPullRequests`. What is
 * read while `visiting` an objective is not kept: the store is about where
 * this session works.
 */
export async function readPanel(
  pi: ExtensionAPI,
  cwd: string,
  visiting = false,
): Promise<GitPanel> {
  const snapshot = visiting
    ? await readSnapshot(pi, cwd, await locateRepo(pi, cwd))
    : await refreshWorktrees(pi, cwd);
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
 * The pull-request index, joined to the checkouts by branch name
 * (`aheadOfPullRequests`). `core/worktree` never learns what a pull request
 * is, and `/git pr` resolves from the active worktree rather than from this
 * panel's cursor. Undefined when GitHub is unavailable, which every caller
 * treats as "draw the panel without it".
 */
export async function readPullRequests(
  pi: ExtensionAPI,
  snapshot: WorktreeSnapshot | undefined,
  opts: { force?: boolean } = {},
): Promise<PullRequestIndex | undefined> {
  if (snapshot === undefined) return undefined;
  const prs = await refreshIndex(pi, snapshot.commonDir, opts);
  if (prs === undefined) return undefined;
  return { prs, ahead: await aheadOfPullRequests(pi, snapshot, prs) };
}

/**
 * The `git` mode: entered with `g` from normal mode, it fills the screen
 * with the worktrees, the active checkout's status, and its log, and turns
 * keys into `/git worktree …` and `/git pr …` dispatches. `v` pushes the subject
 * row's pull-request review; Escape pops it, and from the overview leaves.
 * Local git is read when the mode opens and on `r`; the pull-request index
 * lands on top of it whenever it arrives, and the highlighted row's review
 * is warmed as the cursor settles. The rows draw immediately either way,
 * and every GitHub failure is silent, because a screen that works without
 * GitHub must keep working when GitHub does not. It never runs git or `gh`
 * itself: the host does.
 */
export function createGitMode(
  getHost: () => GitModeHost = gitModeHost,
): ModeDefinition & { screens: ScreenStack; reset(): void } {
  let panel: GitPanel | undefined;
  let focus: Focus | undefined;
  let selectedPath: string | undefined;
  let selectedPr: number | undefined;
  let request = 0;
  let prs: PullRequestIndex | undefined;
  let prsPending = false;
  let detail: PullRequestDetail | undefined;
  /** Bumped per index load, so a slow first `p` cannot overwrite a fast second. */
  let indexLoad = 0;
  let warmTimer: ReturnType<typeof setTimeout> | undefined;
  let warming: AbortController | undefined;
  // The comment filter is a preference: it survives a visit.
  let showAll = false;
  /**
   * What the last frame drew: where the cursor was, and the pull request
   * the screen was about. A key acts on that and on nothing else: not on a
   * row the cursor moved to since, nor on what a read put in its place,
   * which no frame has shown.
   */
  let drawn:
    | {
        focus: Focus | undefined;
        path: string | undefined;
        pr: number | undefined;
        subject: number | undefined;
      }
    | undefined;

  const cancelWarm = (): void => {
    clearTimeout(warmTimer);
    warmTimer = undefined;
    warming?.abort();
    warming = undefined;
  };

  // Also called by session_start: the registry outlives the editor and host.
  const reset = (): void => {
    request++;
    cancelWarm();
    panel = undefined;
    focus = undefined;
    selectedPath = undefined;
    selectedPr = undefined;
    prs = undefined;
    prsPending = false;
    detail = undefined;
    drawn = undefined;
  };

  /** Only the newest read in this visit and session may touch the view. */
  const guard = () => {
    const current = request;
    const host = getHost();
    return {
      host,
      isCurrent: () => current === request && host === getHost(),
    };
  };

  const entries = () => panel?.snapshot?.entries ?? [];
  const highlighted = () =>
    focus === "worktrees"
      ? entries().find((entry) => entry.path === selectedPath)
      : undefined;
  const view = (): PanelView => ({
    focus,
    selectedPath,
    selectedPr,
    prs,
    prsPending,
    detail,
    showAll,
  });
  /** The pull request `v` and `o` act on; see `subjectPullRequest`. */
  const subjectPr = () => subjectPullRequest(panel?.snapshot, view());
  /** Notes what a frame of `width` by `height` drew, for the keys that act. */
  const draw = (width: number, height: number): void => {
    drawn =
      panel?.snapshot === undefined || width < 1 || height < 1
        ? undefined
        : {
            focus,
            path: selectedPath,
            pr: selectedPr,
            subject: subjectPr()?.number,
          };
  };
  /** Whether the cursor is where the last frame drew it. */
  const cursorDrawn = (): boolean =>
    drawn !== undefined &&
    drawn.focus === focus &&
    drawn.path === selectedPath &&
    drawn.pr === selectedPr;
  /** The pull request a key acts on: the subject, if the last frame was about it. */
  const drawnPr = () => {
    const pr = subjectPr();
    return pr !== undefined && cursorDrawn() && drawn?.subject === pr.number
      ? pr
      : undefined;
  };
  /** The worktree a key acts on: the highlighted one, if the last frame drew it so. */
  const drawnEntry = () => (cursorDrawn() ? highlighted() : undefined);
  /**
   * Warms the subject row's detail, debounced unless `immediate`, and
   * cancelling whatever was in flight. A detail that lands for a row the
   * cursor has left — or for a visit that has ended — is dropped: the store
   * keeps it cached, so returning is free.
   */
  const warm = (mode: ModeContext, immediate = false): void => {
    cancelWarm();
    const pr = subjectPr();
    if (pr === undefined) {
      if (detail !== undefined) {
        detail = undefined;
        mode.requestRender();
      }
      return;
    }
    if (detail?.number === pr.number) return;
    const { host, isCurrent } = guard();
    const fetch = () => {
      warmTimer = undefined;
      if (!isCurrent()) return;
      const controller = new AbortController();
      warming = controller;
      host
        .readDetail(pr.number, controller.signal)
        .then((next) => {
          if (controller.signal.aborted || !isCurrent()) return;
          if (next !== undefined && subjectPr()?.number === pr.number) {
            detail = next;
            mode.requestRender();
          }
        })
        .catch(() => {
          // A pull request that will not load is a blank screen, never a toast.
        });
    };
    if (immediate) fetch();
    else warmTimer = setTimeout(fetch, WARM_DELAY_MS);
  };

  /**
   * Lays the pull-request index over whatever local rows are already drawn.
   * An unavailable or failed read *clears* the cells rather than leaving the
   * last ones up: the promise is that the screen degrades to exactly what it
   * was before this feature, and stale pull-request columns beside fresh
   * local rows are not that.
   */
  const loadPrs = (mode: ModeContext, force = false): void => {
    if (panel === undefined) return;
    const { host, isCurrent } = guard();
    const load = ++indexLoad;
    prsPending = true;
    mode.requestRender();
    host
      .readPullRequests({ force })
      .then((next) => {
        if (!isCurrent() || load !== indexLoad) return;
        prs = next;
        prsPending = false;
        detail = undefined;
        // A pull request that closed under the cursor hands it to the first.
        if (
          focus === "prs" &&
          !next?.prs.some((pr) => pr.number === selectedPr)
        ) {
          selectedPr = next?.prs[0]?.number;
          if (selectedPr === undefined) focus = undefined;
        }
        mode.requestRender();
        warm(mode);
      })
      .catch(() => {
        if (!isCurrent() || load !== indexLoad) return;
        prs = undefined;
        prsPending = false;
        detail = undefined;
        if (focus === "prs") focus = undefined;
        selectedPr = undefined;
        mode.requestRender();
      });
  };

  /** Reads local git; the index follows once the rows are up. */
  const load = (mode: ModeContext): void => {
    request++;
    cancelWarm();
    const { host, isCurrent } = guard();
    panel = undefined;
    mode.requestRender();
    host
      .readPanel(
        currentRoom()?.place.cwd ?? mode.ctx.cwd,
        currentRoom() !== undefined,
      )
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
        loadPrs(mode);
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        mode.ctx.ui.notify(errorMessage(error), "error");
        mode.switchTo("normal");
      });
  };

  const act = (line: string, mode: ModeContext): void => {
    // An objective runs it in its own worktree, or says why it does not.
    if (currentRoom()) void mode.target.deliver(line);
    else getHost().dispatch(line);
    mode.switchTo("normal");
  };

  /** The keys the overview and the review share. */
  const shared = (data: string, mode: ModeContext): boolean => {
    if (data === "r") {
      load(mode);
    } else if (data === "p") {
      loadPrs(mode, true);
    } else if (data === "A") {
      showAll = !showAll;
      mode.requestRender();
    } else if (data === "o") {
      // The keyboard path to the same place the number's OSC 8 link goes,
      // for terminals that swallow the escape rather than linking it.
      const pr = drawnPr();
      if (pr !== undefined) act(`/git pr #${pr.number} web`, mode);
    } else {
      return false;
    }
    return true;
  };

  /** The subject row's pull request, its threads filling the screen. */
  const review = (): Screen => ({
    onEnter(mode) {
      warm(mode, true);
    },
    handleInput(data, mode) {
      shared(data, mode);
    },
    render(width, height, theme) {
      draw(width, height);
      return renderReview(panel, view(), width, height, theme);
    },
  });

  const overview = (): Screen => ({
    onEscape(mode) {
      if (focus === undefined) return false;
      focus = undefined;
      selectedPath = undefined;
      selectedPr = undefined;
      mode.requestRender();
      warm(mode);
      return true;
    },
    handleInput(data, mode) {
      const rows = entries();
      const open = prs?.prs ?? [];
      if (data === "w") {
        focus = "worktrees";
        selectedPr = undefined;
        selectedPath =
          rows.find((entry) => entry.path === panel?.snapshot?.active)?.path ??
          rows[0]?.path;
        mode.requestRender();
        warm(mode);
        return;
      }
      if (matchesKey(data, "tab")) {
        // Into the other list, starting on the pull request the worktree
        // selection — or the active checkout — already pointed at.
        if (focus === "prs") {
          focus = "worktrees";
          const branch = open.find((pr) => pr.number === selectedPr)?.branch;
          selectedPr = undefined;
          selectedPath =
            rows.find((entry) => entry.branch === branch)?.path ??
            rows.find((entry) => entry.path === panel?.snapshot?.active)
              ?.path ??
            rows[0]?.path;
        } else if (open.length > 0) {
          selectedPr = (subjectPr() ?? open[0])?.number;
          focus = "prs";
          selectedPath = undefined;
        } else {
          return;
        }
        mode.requestRender();
        warm(mode);
        return;
      }
      const down = data === "j" || matchesKey(data, "down");
      const up = data === "k" || matchesKey(data, "up");
      if (down || up) {
        const count = focus === "prs" ? open.length : rows.length;
        if (focus === undefined || count === 0) return;
        const cursor =
          focus === "prs"
            ? open.findIndex((pr) => pr.number === selectedPr)
            : rows.findIndex((entry) => entry.path === selectedPath);
        const next =
          cursor < 0
            ? down
              ? 0
              : count - 1
            : (cursor + (down ? 1 : -1) + count) % count;
        if (focus === "prs") selectedPr = open[next]?.number;
        else selectedPath = rows[next]?.path;
        mode.requestRender();
        warm(mode);
        return;
      }
      if (shared(data, mode)) return;
      if (data === "v") {
        if (drawnPr() !== undefined) {
          definition.screens.push(review(), mode);
        }
        return;
      }
      if (data === "c") {
        act("/git commit", mode);
        return;
      }
      if (data === "a") {
        if (currentRoom()) return act("/git worktree add", mode);
        mode.switchTo("normal");
        void mode.ctx.ui.input("Add worktree", "branch name").then((branch) => {
          const name = branch?.trim();
          if (name !== undefined && name !== "") {
            getHost().dispatch(`/git worktree add ${name}`);
          }
        });
        return;
      }
      if (focus === "prs") {
        // Selecting a pull request opens it, as clicking its number does.
        const pr = drawnPr();
        if (pr !== undefined && matchesKey(data, "enter")) {
          act(`/git pr #${pr.number} web`, mode);
        }
        return;
      }
      const entry = drawnEntry();
      if (entry === undefined) return;
      if (matchesKey(data, "enter")) {
        act(`/git worktree switch ${entry.name}`, mode);
      } else if (data === "d") {
        act(`/git worktree default ${entry.name}`, mode);
      } else if (data === "x") {
        act(`/git worktree remove ${entry.name}`, mode);
      }
      // Anything else is swallowed; Escape uses the separate modal hook.
    },
    render(width, height, theme) {
      draw(width, height);
      return renderOverview(panel, view(), width, height, theme);
    },
  });

  const definition = createScreenMode({
    name: "git",
    entryKey: "g",
    inRoom: true,
    // The voice its worktree and pull request lines speak with in the chat.
    color: ACCENT,
    root: overview,
    onEnter: (mode) => {
      reset();
      load(mode);
    },
    onExit: reset,
  });
  return Object.assign(definition, { reset });
}
