import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  aheadOfPullRequests,
  type PullRequestDetail,
} from "../../core/github/api.ts";
import {
  type Cell,
  createScreenMode,
  currentRoom,
  type ModeContext,
  type ModeDefinition,
  moveCursor,
  runKey,
  type Screen,
  type ScreenStack,
  type Scroll,
  scrollKey,
  scrollRows,
} from "../../core/modal/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import {
  locateRepo,
  readSnapshot,
  type WorktreeSnapshot,
} from "../../core/worktree/api.ts";
import { ensureDetail, refreshIndex } from "../../session/github/api.ts";
import { loadedVersion, versionLine } from "../../session/version/api.ts";
import { refreshWorktrees, worktrees } from "../../session/worktrees/api.ts";
import {
  ACCENT,
  browsable,
  type Focus,
  type OverviewFrame,
  overviewKeys,
  type PanelView,
  type PullRequestIndex,
  pullRequestOf,
  renderOverview,
  renderReview,
  reviewKeys,
  subjectPullRequest,
} from "./panel.ts";

export {
  type Focus,
  overviewKeys,
  type PanelView,
  type PullRequestIndex,
  pullRequestOf,
  renderOverview,
  renderReview,
  reviewKeys,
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
 * The `git` mode: entered with `g` from normal mode or another view, it fills the screen
 * with the worktrees, the open pull requests, and the active checkout's
 * status and log, and turns keys into `/git worktree …` and `/git pr …` dispatches.
 * The cursor is on the active worktree from the first frame. `v`, and
 * `enter` on a pull request, push its review, which scrolls; Escape pops
 * it, and from the overview leaves. Local git is read when the mode opens
 * and on `r`, which asks GitHub again too; the pull-request index lands on
 * top of the rows whenever it arrives, and the highlighted row's review is
 * warmed as the cursor settles. The rows draw immediately either way, and
 * every GitHub failure is silent, because a screen that works without
 * GitHub must keep working when GitHub does not. It never runs git or `gh`
 * itself: the host does. A key acts only on what the last frame drew the
 * cursor on.
 */
export function createGitMode(
  getHost: () => GitModeHost = gitModeHost,
): ModeDefinition & { screens: ScreenStack; reset(): void } {
  let panel: GitPanel | undefined;
  /** Why the last read of the repository failed, until the next one. */
  let failed: string | undefined;
  let focus: Focus = "worktrees";
  let selectedPath: string | undefined;
  let selectedPr: number | undefined;
  let request = 0;
  let prs: PullRequestIndex | undefined;
  let prsPending = false;
  let detail: PullRequestDetail | undefined;
  /**
   * Why a pull request's threads did not read, by its number, until they
   * are read: wherever the cursors go meanwhile.
   */
  const failedReads = new Map<number, string>();
  /** The pull requests whose read past the cache was cancelled before it came back. */
  const owed = new Set<number>();
  /** Why the index did not read, when it did not. */
  let prsFailed: string | undefined;
  /** The pull request the review screen is of, while it is up: its own, whatever the cursors do. */
  let reviewing: number | undefined;
  /** Bumped per index load, so a slow first read cannot overwrite a fast second. */
  let indexLoad = 0;
  let warmTimer: ReturnType<typeof setTimeout> | undefined;
  let warming: AbortController | undefined;
  /** The pull request a read past the cache is out for, until it lands or is cancelled. */
  let forcing: number | undefined;
  // The comment filter is a preference: it survives a visit.
  let showAll = false;
  /**
   * What the last frame drew: the list the keys worked in, the row of it
   * the cursor was drawn on, and the pull request the screen was about. A
   * key acts on that and on nothing else: not on a row the cursor moved to
   * since, nor on what a read put in its place, which no frame has shown.
   */
  let drawn:
    | {
        focus: Focus;
        path: string | undefined;
        pr: number | undefined;
        subject: number | undefined;
      }
    | undefined;
  /** The overview's last frame: how much a page is, and where its lists are. */
  let frame: OverviewFrame | undefined;

  const cancelWarm = (): void => {
    clearTimeout(warmTimer);
    warmTimer = undefined;
    warming?.abort();
    warming = undefined;
    // A read past the cache that was given up is still owed.
    if (forcing !== undefined) owed.add(forcing);
    forcing = undefined;
  };

  // Also called by session_start: the registry outlives the editor and host.
  const reset = (): void => {
    request++;
    cancelWarm();
    panel = undefined;
    failed = undefined;
    focus = "worktrees";
    selectedPath = undefined;
    selectedPr = undefined;
    prs = undefined;
    prsPending = false;
    detail = undefined;
    // `failedReads` stays: the session keeps the threads it read before,
    // and they are not new on the next visit either.
    prsFailed = undefined;
    reviewing = undefined;
    drawn = undefined;
    frame = undefined;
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
  const open = () => prs?.prs ?? [];
  const bare = (offset?: number): PanelView => ({
    focus,
    ...(selectedPath === undefined ? {} : { selectedPath }),
    ...(selectedPr === undefined ? {} : { selectedPr }),
    ...(prs ? { prs } : {}),
    prsPending,
    ...(detail ? { detail } : {}),
    ...(prsFailed === undefined ? {} : { prsFailed }),
    ...(reviewing === undefined ? {} : { review: reviewing }),
    ...(currentRoom() ? { room: true } : {}),
    showAll,
    ...(offset === undefined ? {} : { offset }),
    ...(failed === undefined ? {} : { failed }),
  });
  /** With why the pull request on screen did not read, if it did not. */
  const view = (offset?: number): PanelView => {
    const seen = bare(offset);
    const number = subjectPullRequest(panel?.snapshot, seen)?.number;
    const says = number === undefined ? undefined : failedReads.get(number);
    return number === undefined || says === undefined
      ? seen
      : { ...seen, detailFailed: { number, says } };
  };
  /** The pull request `v` and `b` act on; see `subjectPullRequest`. */
  const subjectPr = () => subjectPullRequest(panel?.snapshot, view());
  /** Whether the cursor is where the last frame drew it. */
  const cursorDrawn = (): boolean =>
    drawn !== undefined &&
    drawn.focus === focus &&
    (focus === "worktrees"
      ? drawn.path !== undefined && drawn.path === selectedPath
      : drawn.pr !== undefined && drawn.pr === selectedPr);
  /** The pull request a key acts on: the subject, if the last frame was about it. */
  const drawnPr = () => {
    const pr = subjectPr();
    return pr !== undefined && cursorDrawn() && drawn?.subject === pr.number
      ? pr
      : undefined;
  };
  /** The worktree a key acts on: the one under the cursor, if the last frame drew it so. */
  const drawnEntry = () =>
    focus === "worktrees" && cursorDrawn()
      ? entries().find((entry) => entry.path === selectedPath)
      : undefined;
  /**
   * Warms the subject row's detail, debounced unless `immediate`, and
   * cancelling whatever was in flight. A detail that lands for a row the
   * cursor has left, or for a visit that has ended, is dropped: the store
   * keeps it cached, so returning is free.
   */
  const warm = (mode: ModeContext, immediate = false, force = false): void => {
    const pr = subjectPr();
    // The read `r` asked for goes on: what is cached is what it replaces.
    if (!force && pr !== undefined && forcing === pr.number) {
      if (warming !== undefined) return;
      // Still waiting to be sent: it is sent as what it is, past the cache.
      force = true;
    }
    cancelWarm();
    if (pr === undefined) {
      if (detail !== undefined) {
        detail = undefined;
        mode.requestRender();
      }
      return;
    }
    // What could not be read again is asked for again: until it is read, the
    // box goes on saying that what it shows is the read before.
    const stale = failedReads.has(pr.number) || owed.has(pr.number);
    if (detail?.number === pr.number && !force && !stale) return;
    if (stale) force = true;
    if (force) forcing = pr.number;
    const { host, isCurrent } = guard();
    const fetch = () => {
      warmTimer = undefined;
      if (!isCurrent()) return;
      const controller = new AbortController();
      warming = controller;
      const live = () =>
        !controller.signal.aborted &&
        isCurrent() &&
        subjectPr()?.number === pr.number;
      /** Said in the review's box, never in a toast: `r` reads it again. */
      const fail = (says: string): void => {
        if (forcing === pr.number) forcing = undefined;
        if (!live()) return;
        failedReads.set(pr.number, says);
        mode.requestRender();
      };
      host
        .readDetail(pr.number, controller.signal, force ? { force } : undefined)
        .then((next) => {
          if (next === undefined) return fail("GitHub is not available");
          if (!live()) return;
          if (forcing === pr.number) forcing = undefined;
          detail = next;
          failedReads.delete(pr.number);
          owed.delete(pr.number);
          mode.requestRender();
        })
        .catch((error: unknown) => fail(errorMessage(error)));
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
        prsFailed = undefined;
        // The list's cursor starts on the first, and one that closed under it
        // goes back there. A review is of its own pull request (`reviewing`),
        // and says so when that one is gone.
        if (!next?.prs.some((pr) => pr.number === selectedPr))
          selectedPr = next?.prs[0]?.number;
        // A list that is gone or empty has nothing for the keys to work in.
        if (selectedPr === undefined) focus = "worktrees";
        mode.requestRender();
        // Asked anew, the threads are too: they change without a commit.
        if (force) warm(mode, reviewing !== undefined, true);
        else {
          detail = undefined;
          warm(mode);
        }
      })
      .catch((error: unknown) => {
        if (!isCurrent() || load !== indexLoad) return;
        prs = undefined;
        prsPending = false;
        prsFailed = errorMessage(error);
        detail = undefined;
        focus = "worktrees";
        selectedPr = undefined;
        mode.requestRender();
      });
  };

  /** Reads local git; the index follows once the rows are up, asked of GitHub anew with `force`. */
  const load = (mode: ModeContext, force = false): void => {
    request++;
    cancelWarm();
    const { host, isCurrent } = guard();
    panel = undefined;
    failed = undefined;
    // Nothing of the lists is on screen until they are drawn again.
    frame = undefined;
    drawn = undefined;
    mode.requestRender();
    host
      .readPanel(
        currentRoom()?.place.cwd ?? mode.ctx.cwd,
        currentRoom() !== undefined,
      )
      .then((next) => {
        if (!isCurrent()) return;
        panel = next;
        // The cursor starts on the active worktree, and one that is gone goes back there.
        const rows = next.snapshot?.entries ?? [];
        if (!rows.some((entry) => entry.path === selectedPath))
          selectedPath =
            rows.find((entry) => entry.path === next.snapshot?.active)?.path ??
            rows[0]?.path;
        mode.requestRender();
        loadPrs(mode, force);
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        // Said where the lists would be: `r` reads again, and nothing closes by itself.
        failed = errorMessage(error);
        mode.requestRender();
      });
  };

  const act = (line: string, mode: ModeContext): void => {
    // An objective runs it in its own worktree, or says why it does not.
    if (currentRoom()) void mode.target.deliver(line);
    else getHost().dispatch(line);
    mode.switchTo("normal");
  };
  /** Opens the pull request the last frame was about in the browser. */
  const browse = (mode: ModeContext): void => {
    // The keyboard path to the same place the number's OSC 8 link goes,
    // for terminals that swallow the escape rather than linking it.
    const pr = drawnPr();
    if (pr !== undefined) act(`/git pr #${pr.number} web`, mode);
  };

  /**
   * The review of pull request `number`, its threads in one box that
   * scrolls. It is of that one until it is closed, whatever becomes of the
   * row it was opened from, and keeps what its own last frame named: the
   * overview's `drawn` is not its to fill.
   */
  const review = (number: number): Screen => {
    /** The pull request the last frame named in its title, if it drew one. */
    let named: number | undefined;
    let offset = 0;
    /** The rows the last frame gave the text. */
    let room = 0;
    const scroll = (by: Scroll): void => {
      const rows = scrollRows(by, room - 2);
      if (rows === "start") offset = 0;
      else if (rows === "end") offset = Number.MAX_SAFE_INTEGER;
      else offset = Math.max(0, offset + rows);
    };
    const keys = () =>
      reviewKeys(
        named === number ? subjectPr() : undefined,
        showAll,
        browsable(panel),
        {
          browse: (mode) => act(`/git pr #${number} web`, mode),
          all: () => {
            showAll = !showAll;
            // Other threads: what was read is somewhere else by now.
            offset = 0;
          },
        },
      );
    return {
      onEnter(mode) {
        reviewing = number;
        warm(mode, true);
      },
      onExit(mode) {
        reviewing = undefined;
        // The overview is about the row under its cursor again.
        if (detail?.number !== subjectPr()?.number) detail = undefined;
        warm(mode);
      },
      scroll,
      keys,
      onCover() {
        named = undefined;
      },
      handleInput(data, mode) {
        const by = scrollKey(data);
        if (by) scroll(by);
        else if (data === "r") load(mode, true);
        else runKey(keys(), data, mode, definition.screens.offered);
        mode.requestRender();
      },
      render(width, height, theme) {
        const drew = renderReview(panel, view(offset), width, height, theme);
        room = drew.room;
        offset = drew.offset;
        named = drew.subject;
        return drew.lines;
      },
    };
  };

  /** Moves the cursor of `list` as a scroll says; a list stops at its ends. */
  const move = (
    list: Focus,
    by: Scroll,
    mode: ModeContext | undefined,
  ): void => {
    // Before a frame there is no cursor to move.
    if (frame === undefined || panel?.snapshot === undefined) return;
    if (list === "prs") {
      if (!open().length) return;
      selectedPr = moveCursor(
        open().map((pr) => pr.number),
        selectedPr,
        by,
        frame.rooms.prs,
      );
    } else {
      selectedPath = moveCursor(
        entries().map((entry) => entry.path),
        selectedPath,
        by,
        frame.rooms.worktrees,
      );
    }
    focus = list;
    if (mode) warm(mode);
  };
  /** The context of the last key, for the wheel, which comes with none. */
  let last: ModeContext | undefined;
  const wheel = (by: Scroll, at?: Cell): void => {
    // The wheel moves the list it is over, the keys the one they work in.
    const over = (["worktrees", "prs"] as const).find((list) => {
      const box = frame?.boxes[list];
      return (
        at !== undefined &&
        box !== undefined &&
        at.x >= box.x &&
        at.x < box.x + box.width &&
        at.y >= box.y &&
        at.y < box.y + box.height
      );
    });
    if (at !== undefined && over === undefined) return;
    move(over ?? focus, by, last);
  };

  /** The drawn worktree, unless it is the active one: nothing switches to or removes that. */
  const otherEntry = () => {
    const entry = drawnEntry();
    return entry?.path === panel?.snapshot?.active ? undefined : entry;
  };
  const overviewActs = () => {
    const facts = () => {
      const entry = drawnEntry();
      const pr = drawnPr();
      const active = panel?.snapshot?.active;
      return {
        focus,
        ...(entry ? { entry } : {}),
        ...(active === undefined ? {} : { active }),
        ...(pr ? { pr } : {}),
        open: frame?.boxes.prs ? open().length : 0,
        worktrees: frame?.boxes.worktrees !== undefined,
        lists:
          frame?.boxes.worktrees !== undefined ||
          frame?.boxes.prs !== undefined,
        ...(panel?.snapshot?.default === undefined
          ? {}
          : { default: panel.snapshot.default }),
        browsable: browsable(panel),
        ...(currentRoom() ? { room: true } : {}),
      };
    };
    return overviewKeys(facts(), {
      switchTo: (mode) => {
        const entry = otherEntry();
        if (entry) act(`/git worktree switch ${entry.name}`, mode);
      },
      review: (mode) => {
        const pr = drawnPr();
        if (pr !== undefined) definition.screens.push(review(pr.number), mode);
      },
      makeDefault: (mode) => {
        const entry = drawnEntry();
        if (entry) act(`/git worktree default ${entry.name}`, mode);
      },
      remove: (mode) => {
        const entry = otherEntry();
        if (entry) act(`/git worktree remove ${entry.name}`, mode);
      },
      browse,
      commit: (mode) => {
        if (panel?.snapshot !== undefined) act("/git commit", mode);
      },
      add: (mode) => {
        if (panel?.snapshot === undefined) return;
        if (currentRoom()) return act("/git worktree add", mode);
        mode.switchTo("normal");
        void mode.ctx.ui.input("Add worktree", "branch name").then((branch) => {
          const name = branch?.trim();
          if (name !== undefined && name !== "") {
            getHost().dispatch(`/git worktree add ${name}`);
          }
        });
      },
      other: (mode) => {
        // Only a list that is on screen takes the keys.
        const next: Focus = focus === "prs" ? "worktrees" : "prs";
        if (frame?.boxes[next] === undefined) return;
        if (next === "prs" && !open().length) return;
        focus = next;
        warm(mode);
      },
    });
  };

  const overview = (): Screen => ({
    scroll: wheel,
    keys: () => overviewActs().groups,
    onCover() {
      drawn = undefined;
    },
    handleInput(data, mode) {
      last = mode;
      const by = scrollKey(data);
      if (by) move(focus, by, mode);
      else if (data === "r") load(mode, true);
      else
        runKey(overviewActs().groups, data, mode, definition.screens.offered);
      mode.requestRender();
    },
    render(width, height, theme) {
      const drew = renderOverview(panel, view(), width, height, theme);
      frame = drew;
      const entry = entries().find((one) => one.path === drew.path);
      drawn =
        panel?.snapshot === undefined
          ? undefined
          : {
              focus,
              path: drew.path,
              pr: drew.pr,
              subject:
                focus === "prs"
                  ? drew.pr
                  : entry && pullRequestOf(prs, entry)?.number,
            };
      return drew.lines;
    },
  });

  const definition = createScreenMode({
    name: "git",
    entryKey: "g",
    inRoom: true,
    // The voice its worktree and pull request lines speak with in the chat.
    color: ACCENT,
    title: "Git",
    about: () => {
      const version = loadedVersion();
      return version && versionLine(version);
    },
    root: overview,
    onEnter: (mode) => {
      reset();
      last = mode;
      load(mode);
    },
    onExit: reset,
  });
  return Object.assign(definition, { reset });
}
