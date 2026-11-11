import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  type DefinedCommand,
  defineCommand,
  noArgs,
  UsageError,
  type Verb,
} from "../../core/command/api.ts";
import { takeOverLegacy } from "../../core/execution/api.ts";
import { openMenu, setSetting } from "../../core/menu/api.ts";
import { confirm } from "../../core/modal/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import { pick } from "../../core/picker/api.ts";
import {
  announceWorktreeAdded,
  refreshWorktrees,
  setDefault,
  worktrees,
} from "../../session/worktrees/api.ts";
import { approveDocument } from "./approval.ts";
import {
  configDefinition,
  defaultBase,
  defaultKeys,
  INHERIT,
  renderModels,
  resolveModels,
  SESSION,
  stageKeys,
  thinkingLevels,
  toolRows,
} from "./config.ts";
import { canonicalModel, stages } from "./contracts.ts";
import {
  askStopMode,
  type LoopExecutor,
  notRunning,
  parseLoop,
} from "./loop.ts";
import { objNotice, orcaNotice } from "./notice.ts";
import type { Objective } from "./objective.ts";
import {
  type Archived,
  type ArchiveInspection,
  archivedObjectives,
  archiveObjectiveWorktree,
  archiveQuestion,
  inspectArchive,
  reattachWorktree,
  restoreArchived,
} from "./objective-archive.ts";
import { type PlanningOutcome, planningSummary } from "./objective-planning.ts";
import {
  askRunStopMode,
  interruptedRun,
  parseRun,
  type RunExecutor,
} from "./objective-run.ts";
import {
  createObjectiveWorktree,
  findObjective,
  objectiveChoices,
  objectiveDigest,
  parseNew,
} from "./objective-session.ts";
import { loadObjective, loadPlan } from "./objective-store.ts";
import { liveDigest } from "./objective-view.ts";
import {
  activeRun,
  brokenDescription,
  loadedObjective,
  selectObjective,
  selectRun,
} from "./selection.ts";
import { phaseName, statusText } from "./status.ts";
import {
  archiveRun,
  type LegacyLock,
  legacyLocks,
  loadManifest,
  type Repository,
  runEntries,
  type view,
} from "./store.ts";

/** What the verbs need from the wiring function's locals. */
export interface OrcaCommandDeps {
  pi: ExtensionAPI;
  getRepo(ctx: ExtensionContext): Promise<Repository>;
  /** Republish the legacy runs' progress for `repo`. */
  refresh(repo: Repository): void;
  /**
   * Send the loaded objective's context message into this session, as a
   * follow-up: the conversation's instructions and the objective.
   */
  loadContext(
    ctx: ExtensionContext,
    repo: Repository,
    request: string,
    triggerTurn: boolean,
    summary?: string,
  ): void | Promise<void>;
  /**
   * Provision a new objective's worktree in the background, where research
   * can wait for it.
   */
  provision(repo: Repository, objective: Objective): void;
  /**
   * Run the planning gate for objective `key`: planner, validation, plan
   * review, one revision, then the user's approval.
   */
  plan(
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
  ): Promise<PlanningOutcome>;
  /** The loops this session runs, by objective key. */
  loops: Pick<LoopExecutor, "start" | "active">;
  /** The objective runs this session runs, by objective key. */
  runs: Pick<RunExecutor, "start" | "active">;
  /** Diagnose worktree provisioning and offer the doctor's deep pass. */
  doctor(ctx: ExtensionCommandContext, mode: "init" | "doctor"): Promise<void>;
  /**
   * The models the current session can pin, as `provider/id`, for argument
   * completion, which gets no context of its own. Empty before a session
   * starts.
   */
  availableModels(): string[];
}

export const NO_OBJECTIVE =
  "No objective loaded. Load one with /obj open, or start one with /obj new <idea>.";

/** What the takeover dialog says about one legacy lock's recorded owner. */
function legacyLine(lock: LegacyLock): string {
  const owner =
    lock.pid === undefined
      ? "no owner recorded"
      : `pid ${lock.pid}${lock.host ? ` on ${lock.host}` : ""}`;
  const now =
    lock.running === undefined
      ? "cannot be checked from here"
      : lock.running
        ? "**running now**"
        : "not running";
  return `- \`${lock.directory}\` — ${owner}, ${now}`;
}

/**
 * Lists the locks older builds left and, once the user approves, takes each
 * over: it moves aside, kept as evidence, and the next acquirer is free.
 */
async function takeOverLegacyLocks(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  repo: Repository,
): Promise<void> {
  const locks = legacyLocks(repo);
  if (locks.length === 0) {
    ctx.ui.notify("No locks left by an older Orca build remain", "info");
    return;
  }
  requireUI(ctx);
  const approved = await approveDocument(
    pi,
    ctx,
    "Take over locks left by an older Orca build",
    [
      `An older Orca build left ${locks.length === 1 ? "this lock" : `these ${locks.length} locks`}. Processes that build started were not tied to Pi's lifetime, so they may still be running, and they are not stopped automatically: stop any that are before you continue.`,
      "",
      ...locks.map(legacyLine),
      "",
      "Taking a lock over moves it aside to `<lock>.legacy-<time>.lock`, where it is kept as evidence, and frees what it guarded.",
    ].join("\n"),
    { recordDecline: true },
  );
  if (!approved) return;
  const moved: string[] = [];
  const failed: string[] = [];
  for (const lock of locks) {
    try {
      if (takeOverLegacy(lock.directory)) moved.push(lock.directory);
    } catch (error) {
      failed.push(`${lock.directory}: ${errorMessage(error)}`);
    }
  }
  orcaNotice(
    pi,
    [
      `Took over ${moved.length} lock${moved.length === 1 ? "" : "s"} left by an older Orca build`,
      ...failed,
    ].join("\n"),
    failed.length ? "warning" : "success",
  );
}

/** One line per fact the `obj_run` tool's `status` action summarizes. */
export function runSummary(run: ReturnType<typeof view>): string {
  const cancellation: Record<string, string> = {
    requested: "Cancellation requested; awaiting acknowledgment and drain",
    cancelling: "Cancelling; waiting for work to drain",
    drained: "Work drained",
  };
  return [
    `${statusText(run)} · ${phaseName(run.phase)}`,
    run.status === "owned-or-uncertain"
      ? `Owner unobserved: ${run.lock.reason}${run.lock.verdict === "legacy" ? "; take it over with /orca doctor" : ""}`
      : "",
    cancellation[run.cancellation],
  ]
    .filter(Boolean)
    .join("\n");
}

export function requireUI(ctx: ExtensionContext): void {
  if (!ctx.hasUI)
    throw new Error("Orca approval requires an extension-owned interactive UI");
}

/** The first word of `/orca config <target> …`: one stage or tool row, every one of them, or the default rows. */
const configTargets = [...stages, ...toolRows, "all", "default"] as const;
type ConfigTarget = (typeof configTargets)[number];
function isConfigTarget(word: string): word is ConfigTarget {
  return (configTargets as readonly string[]).includes(word);
}
/** The settings keys `/orca config <target>` writes. */
function configKeys(target: ConfigTarget): Array<{
  model: string;
  thinking: string;
}> {
  if (target === "default") return [defaultKeys];
  if (target === "all") return [...stages, ...toolRows].map(stageKeys);
  return [stageKeys(target)];
}

/**
 * `/obj`: the objective workflow. `new` creates an objective (branch,
 * worktree, records) and starts its research and discussion, `open` loads an
 * objective (or opens a legacy run, launched before objectives, read-only),
 * `plan` runs its planning gate up to your approval, `loop` builds its
 * pending phases in its worktree (with instructions, the session first writes
 * an ad-hoc phase), `run` builds its pending phases in parallel and
 * fast-forwards its branch when it drains, `stop` stops that loop or run now
 * or after the work in flight, `status` reports on the loaded objective, and
 * `archive` lands or sets aside the loaded objective (`--undo` restores one;
 * with none loaded it archives the open legacy run). Bare `/obj` is `status`
 * with an objective loaded and `open`'s picker without one.
 */
export function createObjCommand(
  deps: Omit<OrcaCommandDeps, "doctor" | "availableModels">,
): DefinedCommand<ExtensionCommandContext> {
  const { pi, getRepo, refresh, loadContext, provision, plan, loops, runs } =
    deps;

  /**
   * `/obj archive` on the loaded objective: refused while an executor runs
   * it here or holds its lock; asks, naming what goes and what is kept;
   * then archives it and clears the session pointer.
   */
  const archiveLoaded = async (
    ctx: ExtensionCommandContext,
    repo: Repository,
    key: string,
  ): Promise<void> => {
    if (loops.active.has(key) || runs.active.has(key)) {
      ctx.ui.notify(
        "A loop or run of this objective is running here; stop it first (/obj stop).",
        "warning",
      );
      return;
    }
    let inspection: ArchiveInspection;
    try {
      inspection = await inspectArchive(pi, repo, key, ctx.cwd);
    } catch (error) {
      ctx.ui.notify(
        `Orca cannot archive it: ${errorMessage(error)}`,
        "warning",
      );
      return;
    }
    requireUI(ctx);
    const question = archiveQuestion(inspection);
    if (!(await confirm(ctx, question.title, question.body))) return;
    await ctx.waitForIdle();
    let archived: Archived;
    try {
      archived = await archiveObjectiveWorktree(pi, repo, inspection);
    } catch (error) {
      ctx.ui.notify(
        `Orca could not archive it: ${errorMessage(error)}`,
        "error",
      );
      return;
    }
    if (loadedObjective(repo) === key) selectObjective(repo, null);
    await refreshWorktrees(pi, ctx.cwd).catch(() => undefined);
    const { objective } = inspection;
    const { archive } = archived;
    objNotice(
      pi,
      archive.outcome === "landed"
        ? `Archived ${objective.title} · landed; ${objective.branch} and its worktree removed`
        : `Set aside ${objective.title} · tip ${archive.tip?.slice(0, 7) ?? "none"}${archive.ref ? ` kept at ${archive.ref}` : ""}${archived.wip ? " (uncommitted work as one wip: commit)" : ""}\n/obj archive --undo ${objective.slug} restores it`,
      "success",
    );
  };
  /**
   * `/obj archive --undo [slug]`: the archived objective named (or picked),
   * its branch recreated; the next `/obj open` adds the worktree back.
   */
  const undoArchive = async (
    ctx: ExtensionCommandContext,
    repo: Repository,
    ref: string | undefined,
  ): Promise<void> => {
    const archived = archivedObjectives(repo);
    let objective = archived.find((o) => o.key === ref || o.slug === ref);
    if (ref !== undefined && !objective) {
      ctx.ui.notify(`No archived objective named ${ref}.`, "info");
      return;
    }
    if (!objective) {
      if (!archived.length) {
        ctx.ui.notify("No archived objectives.", "info");
        return;
      }
      const picked = await pick(ctx, {
        title: "Restore an archived objective",
        options: archived.map((o) => ({
          value: o.key,
          label: o.title,
          description: `${o.archive?.outcome === "landed" ? "landed" : "set aside"} · ${o.branch}`,
        })),
      });
      if (!picked) return;
      objective = archived.find((o) => o.key === picked.value);
      if (!objective) return;
    }
    try {
      await restoreArchived(pi, repo, objective.key);
    } catch (error) {
      ctx.ui.notify(
        `Orca could not restore it: ${errorMessage(error)}`,
        "warning",
      );
      return;
    }
    objNotice(
      pi,
      `Restored ${objective.title} · ${objective.branch}\n/obj open ${objective.slug} adds its worktree back`,
      "success",
    );
  };

  /**
   * `/obj open <id>` naming no objective: the legacy run with that id, a
   * run launched before objectives, opened read-only for the `o` view
   * (whose listing sends it) and `/obj archive`. It unloads the objective,
   * and is never resumed.
   */
  const openLegacyRun = async (
    ctx: ExtensionCommandContext,
    repo: Repository,
    id: string,
  ): Promise<void> => {
    const entry = runEntries(repo).find(
      (candidate) =>
        (candidate.kind === "run" ? candidate.manifest.id : candidate.key) ===
        id,
    );
    if (!entry) {
      ctx.ui.notify(
        `No objective named ${id}. Open /obj open to pick one.`,
        "info",
      );
      return;
    }
    if (entry.kind === "broken") {
      ctx.ui.notify(
        `Legacy Orca run ${entry.title} cannot be read: ${brokenDescription(entry)}`,
        "warning",
      );
      return;
    }
    if (entry.archived) {
      ctx.ui.notify(`Legacy run ${entry.manifest.id} is archived.`, "info");
      return;
    }
    await ctx.waitForIdle();
    selectObjective(repo, null);
    selectRun(repo, entry.manifest.id);
    refresh(repo);
    const state = entry.state;
    ctx.ui.notify(
      [
        `Legacy run ${entry.manifest.brief.content.title} · read-only, never resumed`,
        `${statusText(state)} · ${phaseName(state.phase)}`,
        `Report: ${entry.manifest.directory}/report.md`,
        "/obj archive archives it",
      ].join("\n"),
      "info",
    );
  };

  const open: Verb<ExtensionCommandContext> = {
    usage: "[slug]",
    description:
      "pick an objective (or name its slug) and load it into this session; a legacy run's id opens it read-only",
    run: async (rest, ctx) => {
      if (rest.length > 1) throw new UsageError("takes at most a slug");
      const repo = await getRepo(ctx);
      let key = rest[0];
      if (key === undefined) {
        const choices = await objectiveChoices(pi, repo, loadedObjective(repo));
        if (!choices.length) {
          ctx.ui.notify(
            "No objectives. Use /obj new <idea> to start one.",
            "info",
          );
          return;
        }
        const picked = await pick(ctx, {
          title: "Orca objectives",
          options: choices,
        });
        if (!picked) return;
        key = picked.value;
      } else {
        const found = findObjective(repo, key);
        if (!found) {
          await openLegacyRun(ctx, repo, key);
          return;
        }
        if (found.archive) {
          ctx.ui.notify(
            `Objective ${found.title} is archived (${found.archive.outcome}).`,
            "info",
          );
          return;
        }
        key = found.key;
      }
      await ctx.waitForIdle();
      selectObjective(repo, key);
      // Restored by `/obj archive --undo` (or removed by hand): the
      // worktree comes back on its branch, provisioned as when created.
      const objective = loadObjective(repo, key);
      try {
        if (await reattachWorktree(pi, repo, objective)) {
          provision(repo, objective);
          announceWorktreeAdded(pi, {
            name: path.basename(objective.worktree),
            branch: objective.branch,
          });
          await refreshWorktrees(pi, ctx.cwd).catch(() => undefined);
        }
      } catch (error) {
        ctx.ui.notify(
          `Orca could not add the worktree back: ${errorMessage(error)}`,
          "warning",
        );
      }
      const { records, digest } = await objectiveDigest(pi, repo, key);
      await loadContext(
        ctx,
        repo,
        "Orca objective loaded. Continue where it stands; loading does not authorize planning or execution.",
        false,
        `Objective loaded · ${records.objective.title}`,
      );
      ctx.ui.notify(digest, "info");
    },
  };
  const status = noArgs<ExtensionCommandContext>({
    usage: "",
    description:
      "report the loaded objective's state, phases and open decisions",
    run: async (_rest, ctx) => {
      const repo = await getRepo(ctx);
      const key = loadedObjective(repo);
      if (key) {
        // What the disk cannot say: a stop asked of, or a ruling
        // awaited by, an executor this session runs.
        const loop = loops.active.get(key);
        const running = runs.active.get(key);
        ctx.ui.notify(
          await liveDigest(pi, repo, key, {
            stopping: (loop?.stopping() ?? running?.stopping()) !== undefined,
            waiting: loop?.waiting() ?? false,
          }),
          "info",
        );
        return;
      }
      ctx.ui.notify(NO_OBJECTIVE, "info");
    },
  });

  const command: DefinedCommand<ExtensionCommandContext> = defineCommand({
    name: "obj",
    description:
      "Create, open, plan, build, inspect and archive objectives: /obj <verb>",
    help: (text, ctx, error) => {
      ctx.ui.notify(text, error === undefined ? "info" : "error");
    },
    bare: {
      description:
        "the loaded objective's status; with none loaded, pick one to open",
      run: async (ctx) => {
        const repo = await getRepo(ctx);
        if (loadedObjective(repo)) await status.run([], ctx);
        // The picker needs the TUI; elsewhere the usage says what to type.
        else if (ctx.mode !== "tui") ctx.ui.notify(command.usage, "info");
        else await open.run([], ctx);
      },
    },
    verbs: {
      new: {
        usage: "[--base <ref>] <idea>",
        description:
          "create an objective: branch feature/<slug>, worktree orca-<slug>, research and discussion",
        run: async (rest, ctx) => {
          let parsed: ReturnType<typeof parseNew>;
          try {
            parsed = parseNew(rest);
          } catch (error) {
            throw new UsageError(errorMessage(error));
          }
          if (parsed.idea === "") throw new UsageError("needs an idea");
          const repo = await getRepo(ctx);
          let objective: Objective;
          try {
            objective = await createObjectiveWorktree(pi, repo, {
              idea: parsed.idea,
              base: parsed.base ?? defaultBase(worktrees.get()),
              cwd: ctx.cwd,
            });
          } catch (error) {
            ctx.ui.notify(
              `Orca could not create the objective: ${errorMessage(error)}`,
              "error",
            );
            return;
          }
          selectObjective(repo, objective.key);
          provision(repo, objective);
          announceWorktreeAdded(pi, {
            name: `orca-${objective.slug}`,
            branch: objective.branch,
          });
          await refreshWorktrees(pi, ctx.cwd).catch(() => undefined);
          await loadContext(
            ctx,
            repo,
            "New objective: call obj_research with its key, then discuss it in this conversation.",
            true,
            `Objective created · ${objective.branch}`,
          );
        },
      },
      open,
      plan: noArgs({
        usage: "",
        description:
          "plan the loaded objective: phases, plan review and one revision, then your approval",
        run: async (_rest, ctx) => {
          const repo = await getRepo(ctx);
          const key = loadedObjective(repo);
          if (!key) {
            ctx.ui.notify(NO_OBJECTIVE, "info");
            return;
          }
          requireUI(ctx);
          await ctx.waitForIdle();
          let outcome: PlanningOutcome;
          try {
            outcome = await plan(ctx, repo, key);
          } catch (error) {
            ctx.ui.notify(
              `Orca could not plan: ${errorMessage(error)}`,
              "error",
            );
            return;
          }
          const summary = planningSummary(outcome);
          // An installed plan has its chat line already.
          if (outcome.status !== "installed") ctx.ui.notify(summary, "warning");
          await loadContext(
            ctx,
            repo,
            outcome.status === "installed"
              ? "The user ran /obj plan and approved the plan; it is installed. Summarize it in a line or two."
              : outcome.status === "declined"
                ? "The user ran /obj plan and declined the proposed plan. Ask what to change, record it, and plan again when they say go."
                : `The user ran /obj plan and no plan validated:\n${summary}\nExplain what blocked it in plain terms; plan again when they say go.`,
            false,
            summary.split("\n")[0],
          );
        },
      }),
      loop: {
        usage: "[--until P<n>] [instructions]",
        description:
          "build the loaded objective's pending phases in order, one commit each; instructions first add one ad-hoc phase",
        run: async (rest, ctx) => {
          let parsed: ReturnType<typeof parseLoop>;
          try {
            parsed = parseLoop(rest);
          } catch (error) {
            throw new UsageError(errorMessage(error));
          }
          const repo = await getRepo(ctx);
          const key = loadedObjective(repo);
          if (!key) {
            ctx.ui.notify(NO_OBJECTIVE, "info");
            return;
          }
          requireUI(ctx);
          const { until, instructions } = parsed;
          if (instructions) {
            // The session writes the ad-hoc phase, then starts the loop.
            await loadContext(
              ctx,
              repo,
              `The user ran /obj loop${until ? ` --until ${until}` : ""} with instructions: ${JSON.stringify(instructions)}. Write one ad-hoc phase from them (title, goal, 1–3 acceptance commands) and call obj_loop with it${until ? ` and until ${until}` : ""}.`,
              true,
              "Loop · writing the ad-hoc phase",
            );
            return;
          }
          await ctx.waitForIdle();
          try {
            const loop = await loops.start(
              ctx,
              repo,
              key,
              until ? { until } : {},
            );
            ctx.ui.notify(
              `Loop started · ${loop.phases.join(", ") || "final acceptance"}`,
              "info",
            );
          } catch (error) {
            ctx.ui.notify(
              `Orca could not start the loop: ${errorMessage(error)}`,
              "error",
            );
          }
        },
      },
      run: {
        usage: "[P<n>…]",
        description:
          "build the loaded objective's pending phases (or the named ones) in parallel, then fast-forward its branch",
        run: async (rest, ctx) => {
          let named: string[];
          try {
            named = parseRun(rest);
          } catch (error) {
            throw new UsageError(errorMessage(error));
          }
          const repo = await getRepo(ctx);
          const key = loadedObjective(repo);
          if (!key) {
            ctx.ui.notify(NO_OBJECTIVE, "info");
            return;
          }
          requireUI(ctx);
          await ctx.waitForIdle();
          try {
            const run = await runs.start(ctx, repo, key, { phases: named });
            if (!run) return;
            ctx.ui.notify(
              `Run ${run.run} ${run.resumed ? "resumed" : "started"} · ${run.phases.join(", ") || "drain"}`,
              "info",
            );
          } catch (error) {
            ctx.ui.notify(
              `Orca could not start the run: ${errorMessage(error)}`,
              "error",
            );
          }
        },
      },
      stop: noArgs({
        usage: "",
        description:
          "stop the loaded objective's loop or run: now, or after the work in flight",
        run: async (_rest, ctx) => {
          const repo = await getRepo(ctx);
          const key = loadedObjective(repo);
          if (!key) {
            ctx.ui.notify(NO_OBJECTIVE, "info");
            return;
          }
          const running = runs.active.get(key);
          if (running) {
            requireUI(ctx);
            const mode = await askRunStopMode(ctx);
            if (!mode) return;
            running.stop(mode);
            ctx.ui.notify(
              mode === "now"
                ? `Run ${running.run} stopping at its next checkpoint, then draining`
                : `Run ${running.run} starts no new phase; it drains once the ones in flight finish`,
              "info",
            );
            return;
          }
          const loop = loops.active.get(key);
          if (!loop) {
            const plan = loadPlan(repo, key);
            const interrupted = interruptedRun(plan);
            ctx.ui.notify(
              interrupted
                ? `No run runs in this session; ${interrupted} was interrupted and /obj run resumes it.`
                : notRunning(plan),
              "info",
            );
            return;
          }
          requireUI(ctx);
          const mode = await askStopMode(ctx, loop);
          if (!mode) return;
          loop.stop(mode);
          ctx.ui.notify(
            mode === "now"
              ? "Loop stopping at its next checkpoint"
              : `Loop stops after ${loop.current() ?? "the current phase"}`,
            "info",
          );
        },
      }),
      status,
      archive: {
        usage: "[--undo [slug]]",
        description:
          "archive the loaded objective (landed: remove its worktree and branch; else set it aside), --undo restores one; with no objective loaded, the open legacy run",
        run: async (rest, ctx) => {
          const repo = await getRepo(ctx);
          if (rest[0] === "--undo") {
            if (rest.length > 2)
              throw new UsageError("--undo takes at most a slug");
            await undoArchive(ctx, repo, rest[1]);
            return;
          }
          if (rest.length)
            throw new UsageError("takes no arguments but --undo [slug]");
          const key = loadedObjective(repo);
          if (key) {
            await archiveLoaded(ctx, repo, key);
            return;
          }
          const run = activeRun(repo);
          if (!run) {
            ctx.ui.notify(
              "No objective loaded and no legacy run open. Load an objective with /obj open.",
              "info",
            );
            return;
          }
          requireUI(ctx);
          if (
            !(await confirm(
              ctx,
              `Archive legacy Orca run ${run.brief.content.title}?`,
              "Reports, journals, briefs, and worktrees are retained. The run must have drained and have no unresolved owner.",
            ))
          )
            return;
          try {
            archiveRun(loadManifest(repo, run.id));
          } catch (error) {
            ctx.ui.notify(
              `Orca could not archive it: ${errorMessage(error)}`,
              "warning",
            );
            return;
          }
          selectRun(repo, null);
          refresh(repo);
          objNotice(pi, `Archived legacy run ${run.brief.content.title}`);
        },
        complete: (done, word) =>
          done.length === 0
            ? ["--undo"]
                .filter((candidate) => candidate.startsWith(word))
                .map((candidate) => ({ value: candidate, label: candidate }))
            : [],
      },
    },
  });
  return command;
}

/**
 * `/orca`: what Orca keeps per repository. `init` and `doctor` set up and
 * diagnose worktree provisioning and the repository's checks (`doctor` also
 * takes over locks an older build left), and `config` chooses the default
 * worktree and the per-stage model and thinking defaults. Everything about
 * one objective is `/obj`'s.
 */
export function createOrcaCommand(
  deps: Pick<OrcaCommandDeps, "pi" | "getRepo" | "doctor" | "availableModels">,
): DefinedCommand<ExtensionCommandContext> {
  const { pi, getRepo, doctor, availableModels } = deps;
  return defineCommand<ExtensionCommandContext>({
    name: "orca",
    description:
      "Set up, check and configure Orca for this repository: /orca <verb>",
    help: (text, ctx, error) => {
      ctx.ui.notify(text, error === undefined ? "info" : "error");
    },
    verbs: {
      init: noArgs({
        usage: "",
        description:
          "set up this repository for Orca: check the layout and derive worktree provisioning",
        run: (_rest, ctx) => doctor(ctx, "init"),
      }),
      doctor: noArgs({
        usage: "",
        description:
          "diagnose worktree provisioning and checks, offer to re-derive .orca/setup and .orca/checks.json, and take over locks an older build left",
        run: async (_rest, ctx) => {
          // Locks an older build left block what they guard: offered first.
          const repo = await getRepo(ctx);
          if (legacyLocks(repo).length)
            await takeOverLegacyLocks(pi, ctx, repo);
          await doctor(ctx, "doctor");
        },
      }),
      config: {
        usage: "[<stage>|all|default <provider/id> [<thinking>]]",
        description:
          "choose the default worktree and per-stage model and thinking defaults (bare: open the menu)",
        run: async (rest, ctx) => {
          const repo = await getRepo(ctx);
          const def = configDefinition(ctx, repo);
          if (rest.length === 0) {
            const snapshot = await refreshWorktrees(pi, ctx.cwd);
            // TUI only: openMenu rejects elsewhere, naming the mode. The
            // menu shows the table itself, so nothing is printed after it.
            await openMenu(
              ctx,
              configDefinition(
                ctx,
                repo,
                snapshot && {
                  snapshot,
                  write: async (name) => {
                    await setDefault(pi, ctx.cwd, name ?? undefined);
                  },
                },
              ),
            );
          } else {
            const [target, typed, thinking, ...extra] = rest;
            const model =
              typed === undefined ? undefined : canonicalModel(typed);
            if (!isConfigTarget(target))
              throw new UsageError(
                `unknown stage "${target}"; expected one of ${configTargets.join(", ")}`,
              );
            if (model === undefined)
              throw new UsageError("needs a provider/id model");
            if (extra.length) throw new UsageError("takes at most three words");
            const keys = configKeys(target);
            const option = (key: string, value: string) =>
              def.properties
                .find((property) => property.key === key)
                ?.options.some((candidate) => candidate.value === value);
            // Every row of the target accepts the same options, so the first
            // row's check covers the write to all of them.
            if (!option(keys[0].model, model))
              throw new UsageError(
                `unknown model "${model}"; expected ${target === "default" ? SESSION : INHERIT} or an available provider/id`,
              );
            if (thinking !== undefined && !option(keys[0].thinking, thinking))
              throw new UsageError(
                `unknown thinking level "${thinking}"; expected ${target === "default" ? SESSION : INHERIT} or one of ${thinkingLevels.join(", ")}`,
              );
            for (const row of keys) {
              setSetting(ctx.cwd, def, row.model, model);
              if (thinking !== undefined)
                setSetting(ctx.cwd, def, row.thinking, thinking);
            }
            ctx.ui.notify(renderModels(resolveModels(ctx, repo)), "info");
          }
        },
        complete: (done, word) => {
          const target = done[0];
          const candidates: readonly string[] =
            done.length === 0
              ? configTargets
              : done.length === 1
                ? [
                    target === "default" ? SESSION : INHERIT,
                    ...availableModels(),
                  ]
                : done.length === 2
                  ? [
                      target === "default" ? SESSION : INHERIT,
                      ...thinkingLevels,
                    ]
                  : [];
          return candidates
            .filter((candidate) => candidate.startsWith(word))
            .map((candidate) => ({ value: candidate, label: candidate }));
        },
      },
    },
  });
}
