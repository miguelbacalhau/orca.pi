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
import type { OrcaController } from "./controller.ts";
import {
  askStopMode,
  type LoopExecutor,
  notRunning,
  parseLoop,
} from "./loop.ts";
import { orcaNotice } from "./notice.ts";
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
import { pendingResolutions } from "./resolution.ts";
import {
  activeRun,
  BROKEN,
  brokenDescription,
  LEGACY,
  loadedObjective,
  runChoices,
  selectObjective,
  selectPreparation,
  selectRun,
} from "./selection.ts";
import { phaseName, statusText } from "./status.ts";
import {
  archived,
  archiveRun,
  dismissBroken,
  type LegacyLock,
  legacyLocks,
  loadManifest,
  type Repository,
  requestCancellation,
  runEntries,
  savePreparation,
  view,
} from "./store.ts";

/** What the verbs need from the wiring function's locals. */
export interface OrcaCommandDeps {
  pi: ExtensionAPI;
  controller: Pick<OrcaController, "start" | "active">;
  getRepo(ctx: ExtensionContext): Promise<Repository>;
  /** Republish run progress for `repo`. */
  refresh(repo: Repository): void;
  /**
   * Send the context message into this session, as a follow-up: the run
   * flow's instructions and targets, or the loaded objective's.
   */
  loadContext(
    ctx: ExtensionContext,
    repo: Repository,
    request: string,
    triggerTurn: boolean,
    summary?: string,
    flow?: ContextFlow,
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
  /** Open the chat discussion of the active run's pending blocker. */
  discussResolution(
    ctx: ExtensionContext,
    repo: Repository,
  ): void | Promise<void>;
  /** Diagnose worktree provisioning and offer the doctor's deep pass. */
  doctor(ctx: ExtensionCommandContext, mode: "init" | "doctor"): Promise<void>;
  /**
   * The models the current session can pin, as `provider/id`, for argument
   * completion, which gets no context of its own. Empty before a session
   * starts.
   */
  availableModels(): string[];
}

/** Which conversation instructions a context message carries. */
export type ContextFlow = "run" | "objective";

export const NO_ACTIVE_RUN = "No run selected. Select one with /orca list.";
export const NO_OBJECTIVE =
  "No objective loaded. Load one with /orca open, or start one with /orca new <idea>.";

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

/** One line per fact the `orca_run` tool's `status` action summarizes. */
export function runSummary(run: ReturnType<typeof view>): string {
  const cancellation: Record<string, string> = {
    requested: "Cancellation requested; awaiting acknowledgment and drain",
    cancelling: "Cancelling; waiting for work to drain",
    drained: "Work drained",
  };
  return [
    `${statusText(run)} · ${phaseName(run.phase)}`,
    run.status === "owned-or-uncertain"
      ? `Owner unobserved: ${run.lock.reason}${run.lock.verdict === "legacy" ? "; take it over from /orca list" : ""}`
      : "",
    cancellation[run.cancellation],
    ...run.resolutions.map((resolution) => resolution.reason),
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
 * `/orca`: the workflow's one slash command. `new` creates an objective
 * (branch, worktree, records) and starts its research and discussion,
 * `open` loads an objective, `plan` runs its planning gate up to your
 * approval, `loop` builds its pending phases in its worktree (with
 * instructions, the session first writes an ad-hoc phase), `run` builds its
 * pending phases in parallel and fast-forwards its branch when it drains,
 * `stop` stops that loop or run now or after the work in flight, `status`
 * reports on the loaded
 * objective (or else the selected run), `archive` lands or sets aside the
 * loaded objective (`--undo` restores one; with none loaded it hides the
 * selected drained run). The run flow stays beside it until
 * objectives can run in parallel: `prepare` starts a run interview, `list`
 * selects a run in place and loads its context, `retry` opens the blocker
 * discussion, `cancel` asks the executing or selected run to stop at its
 * next checkpoint, `init` and `doctor` set
 * up and diagnose worktree provisioning, and `config` chooses the
 * per-stage model and thinking defaults. A run's controller is started only
 * through the `orca_*` tools; the loop starts from `/orca loop` or
 * `orca_loop`.
 */
export function createOrcaCommand(
  deps: OrcaCommandDeps,
): DefinedCommand<ExtensionCommandContext> {
  const {
    pi,
    controller,
    getRepo,
    refresh,
    loadContext,
    discussResolution,
    provision,
    plan,
    loops,
    runs,
    doctor,
    availableModels,
  } = deps;

  /**
   * `/orca archive` on the loaded objective: refused while an executor runs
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
        "A loop or run of this objective is running here; stop it first (/orca stop).",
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
    orcaNotice(
      pi,
      archive.outcome === "landed"
        ? `Archived ${objective.title} · landed; ${objective.branch} and its worktree removed`
        : `Set aside ${objective.title} · tip ${archive.tip?.slice(0, 7) ?? "none"}${archive.ref ? ` kept at ${archive.ref}` : ""}${archived.wip ? " (uncommitted work as one wip: commit)" : ""}\n/orca archive --undo ${objective.slug} restores it`,
      "success",
    );
  };
  /**
   * `/orca archive --undo [slug]`: the archived objective named (or picked),
   * its branch recreated; the next `/orca open` adds the worktree back.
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
    orcaNotice(
      pi,
      `Restored ${objective.title} · ${objective.branch}\n/orca open ${objective.slug} adds its worktree back`,
      "success",
    );
  };

  return defineCommand<ExtensionCommandContext>({
    name: "orca",
    description:
      "Create, open, plan, build and inspect Orca objectives; start, select, retry, cancel and archive runs; configure Orca: /orca <verb>",
    help: (text, ctx, error) => {
      ctx.ui.notify(text, error === undefined ? "info" : "error");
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
            "New objective: call orca_research with its key, then discuss it in this conversation.",
            true,
            `Objective created · ${objective.branch}`,
            "objective",
          );
        },
      },
      open: {
        usage: "[slug]",
        description:
          "pick an objective (or name its slug) and load it into this session",
        run: async (rest, ctx) => {
          if (rest.length > 1) throw new UsageError("takes at most a slug");
          const repo = await getRepo(ctx);
          let key = rest[0];
          if (key === undefined) {
            const choices = await objectiveChoices(
              pi,
              repo,
              loadedObjective(repo),
            );
            if (!choices.length) {
              ctx.ui.notify(
                "No objectives. Use /orca new <idea> to start one.",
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
              ctx.ui.notify(
                `No objective named ${key}. Open /orca open to pick one.`,
                "info",
              );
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
          // Restored by `/orca archive --undo` (or removed by hand): the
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
            "objective",
          );
          ctx.ui.notify(digest, "info");
        },
      },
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
              ? "The user ran /orca plan and approved the plan; it is installed. Summarize it in a line or two."
              : outcome.status === "declined"
                ? "The user ran /orca plan and declined the proposed plan. Ask what to change, record it, and plan again when they say go."
                : `The user ran /orca plan and no plan validated:\n${summary}\nExplain what blocked it in plain terms; plan again when they say go.`,
            false,
            summary.split("\n")[0],
            "objective",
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
              `The user ran /orca loop${until ? ` --until ${until}` : ""} with instructions: ${JSON.stringify(instructions)}. Write one ad-hoc phase from them (title, goal, 1–3 acceptance commands) and call orca_loop with it${until ? ` and until ${until}` : ""}.`,
              true,
              "Loop · writing the ad-hoc phase",
              "objective",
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
                ? `No run runs in this session; ${interrupted} was interrupted and /orca run resumes it.`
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
      status: noArgs({
        usage: "",
        description:
          "report the loaded objective's state, phases and open decisions (else the selected run's status)",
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
                stopping:
                  (loop?.stopping() ?? running?.stopping()) !== undefined,
                waiting: loop?.waiting() ?? false,
              }),
              "info",
            );
            return;
          }
          const run = activeRun(repo);
          if (!run) {
            ctx.ui.notify(NO_OBJECTIVE, "info");
            return;
          }
          // Read-only: the `orca_run` tool's `status` also renders
          // `report.md`; this verb writes nothing.
          const state = view(run);
          const pending = pendingResolutions(run);
          ctx.ui.notify(
            [
              `${run.brief.content.title} · ${run.id}`,
              runSummary(state),
              ...pending.map(
                (resolution) =>
                  `${resolution.id} · ${phaseName(resolution.phase)} · ${resolution.investigations.length} investigation${resolution.investigations.length === 1 ? "" : "s"} saved`,
              ),
            ].join("\n"),
            "info",
          );
        },
      }),
      archive: {
        usage: "[--undo [slug]]",
        description:
          "archive the loaded objective (landed: remove its worktree and branch; else set it aside), --undo restores one; with no objective loaded, the selected drained run",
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
              "No objective loaded and no run selected. Load one with /orca open, or select a run with /orca list.",
              "info",
            );
            return;
          }
          requireUI(ctx);
          if (
            !(await confirm(
              ctx,
              `Archive Orca run ${run.brief.content.title}?`,
              "Reports, journals, briefs, and worktrees are retained. The run must have drained and have no unresolved owner.",
            ))
          )
            return;
          archiveRun(loadManifest(repo, run.id));
          selectRun(repo, null);
          refresh(repo);
          await loadContext(
            ctx,
            repo,
            "Run archived. No run is selected.",
            false,
            "Run archived",
          );
        },
        complete: (done, word) =>
          done.length === 0
            ? ["--undo"]
                .filter((candidate) => candidate.startsWith(word))
                .map((candidate) => ({ value: candidate, label: candidate }))
            : [],
      },
      init: noArgs({
        usage: "",
        description:
          "set up this repository for Orca: check the layout and derive worktree provisioning",
        run: (_rest, ctx) => doctor(ctx, "init"),
      }),
      doctor: noArgs({
        usage: "",
        description:
          "diagnose worktree provisioning and offer to re-derive .orca/setup",
        run: (_rest, ctx) => doctor(ctx, "doctor"),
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
      prepare: {
        usage: "<description>",
        description: "legacy run flow: research and interview a new run",
        run: async (rest, ctx) => {
          const description = rest.join(" ");
          if (description === "") throw new UsageError("needs a description");
          const repo = await getRepo(ctx);
          const preparation = savePreparation(repo, {
            title: description,
            outcome: description,
            requirements: [{ id: "R1", text: description }],
            nonGoals: [],
            direction: [],
            inputs: [],
            outputs: [],
            constraints: [],
            doubtRule: "prefer-smaller-scope",
            checkpoint: "straight-through",
          });
          selectPreparation(repo, preparation.id);
          await loadContext(
            ctx,
            repo,
            "New preparation: research this idea, then interview in this conversation.",
            true,
            "Interview started",
          );
        },
      },
      list: {
        usage: "[id]",
        description:
          "legacy run flow: pick a run (or take <id>) and load its context; a ✕ row offers dismissal or a lock takeover",
        run: async (rest, ctx) => {
          if (rest.length > 1) throw new UsageError("takes at most a run id");
          const repo = await getRepo(ctx);
          // An explicit id skips the picker: the orca mode's run list sends
          // one for the row the user chose there.
          let chosen = rest[0];
          if (chosen === undefined) {
            const choices = runChoices(repo, activeRun(repo)?.id, {
              legacy: true,
            });
            if (!choices.length) {
              ctx.ui.notify(
                "No runs. Use /orca new <idea> to start an objective, or /orca prepare <description> for a run.",
                "info",
              );
              return;
            }
            const picked = await pick(ctx, {
              title: "Orca runs",
              options: choices,
            });
            if (!picked) return;
            chosen = picked.value;
          }
          if (chosen === LEGACY) {
            await takeOverLegacyLocks(pi, ctx, repo);
            refresh(repo);
            return;
          }
          const key = chosen.startsWith(BROKEN)
            ? chosen.slice(BROKEN.length)
            : chosen;
          const entry = runEntries(repo).find(
            (candidate) =>
              (candidate.kind === "run"
                ? candidate.manifest.id
                : candidate.key) === key,
          );
          if (entry?.kind === "broken") {
            const notice = `Orca run ${entry.title} cannot be read: ${brokenDescription(entry)}`;
            // Only a picked row offers dismissal; a bare id just explains.
            if (!chosen.startsWith(BROKEN) || entry.owned) {
              ctx.ui.notify(
                entry.owned
                  ? `${notice}. A lock exists for it, so it stays until its owner drains.`
                  : notice,
                "warning",
              );
              return;
            }
            requireUI(ctx);
            if (
              !(await approveDocument(
                pi,
                ctx,
                "Dismiss broken Orca run",
                `${notice}\n\nDismiss it? Nothing is deleted: its records move under \`.orca/pi/broken/${entry.key}/\`:\n\n${entry.paths.map((entry) => `- ${entry}`).join("\n")}`,
                { recordDecline: true },
              ))
            )
              return;
            dismissBroken(repo, entry.key);
            refresh(repo);
            orcaNotice(
              pi,
              `Dismissed ${entry.title} to .orca/pi/broken/${entry.key}/`,
            );
            return;
          }
          const run = entry?.manifest;
          if (!run || entry.archived) {
            ctx.ui.notify(
              "That run is no longer available. Open /orca list again.",
              "info",
            );
            return;
          }
          await ctx.waitForIdle();
          const manifest = loadManifest(repo, run.id);
          if (archived(manifest)) {
            ctx.ui.notify(
              "That run was archived. Open /orca list again.",
              "info",
            );
            return;
          }
          // Selection never moves the session: the run's worktrees are
          // reached only by explicit navigation.
          selectRun(repo, manifest.id);
          refresh(repo);
          await loadContext(
            ctx,
            repo,
            "Orca run selected. Context only; selection does not authorize execution or continuation.",
            false,
            `Run selected · ${manifest.brief.content.title}`,
          );
        },
      },
      retry: noArgs({
        usage: "",
        description:
          "legacy run flow: discuss a specification or planning blocker in chat",
        run: async (_rest, ctx) => {
          const repo = await getRepo(ctx);
          const run = activeRun(repo);
          if (!run) {
            ctx.ui.notify(NO_ACTIVE_RUN, "info");
            return;
          }
          const state = view(run);
          const olderSpecBlock =
            state.status === "finished" &&
            (state.outcome as { status?: string } | undefined)?.status ===
              "blocked" &&
            state.phase === "Specification";
          if (
            (!state.resolutions.length || state.status === "finished") &&
            !olderSpecBlock
          ) {
            ctx.ui.notify(
              `${statusText(state)} · ${phaseName(state.phase)}. No eligible escalation. ${state.status === "finished" ? "Retry of terminal implementation, integration, or verification outcomes is unsupported; inspect the report." : "Ask for status, cancellation, or continuation of a drained interruption in this conversation."}`,
              "info",
            );
            return;
          }
          try {
            if (state.owned)
              throw new Error(
                "Run ownership exists; wait for it to drain before retry discussion.",
              );
            if (olderSpecBlock) {
              // Replay the saved rejected candidate into a pending request,
              // without a new revision.
              await controller.start(ctx, repo, run).done;
            } else await discussResolution(ctx, repo);
          } catch (error) {
            ctx.ui.notify(
              `Orca retry could not start: ${errorMessage(error)}`,
              "error",
            );
          }
        },
      }),
      cancel: noArgs({
        usage: "",
        description:
          "legacy run flow: cancel the run this session is executing, or else the selected run",
        run: async (_rest, ctx) => {
          const repo = await getRepo(ctx);
          const executing = [...controller.active.values()];
          const run =
            executing.length === 1 ? executing[0].manifest : activeRun(repo);
          if (!run) {
            ctx.ui.notify("No run to cancel", "info");
            return;
          }
          requireUI(ctx);
          if (
            !(await confirm(
              ctx,
              `Cancel Orca run ${run.brief.content.title}?`,
              "It stops at its next checkpoint and can be continued later.",
            ))
          )
            return;
          orcaNotice(pi, requestCancellation(run));
        },
      }),
    },
  });
}
