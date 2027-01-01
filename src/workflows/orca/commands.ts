import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { setTimeout } from "node:timers/promises";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Mark } from "../../core/answers/api.ts";
import {
  type DefinedCommand,
  defineCommand,
  noArgs,
  UsageError,
  type Verb,
} from "../../core/command/api.ts";
import { ownedExec } from "../../core/execution/api.ts";
import { openMenu, setSettings } from "../../core/menu/api.ts";
import {
  leaveRoom,
  movable,
  now,
  openMode,
  whenGiven,
} from "../../core/modal/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import { pick, withoutTerminal } from "../../core/picker/api.ts";
import {
  type Harness,
  harnesses,
  isHarness,
} from "../../core/subagents/api.ts";
import {
  INHERIT,
  modelChoices,
  type RowKeys,
  thinkingChoices,
} from "../../session/agents/api.ts";
import { fromUser, type Ran } from "../../session/origin/api.ts";
import {
  announceWorktreeAdded,
  refreshWorktrees,
  setDefault,
} from "../../session/worktrees/api.ts";
import {
  type ConfigRow,
  checksAtOnceKey,
  configDefinition,
  defaultKeys,
  renderModels,
  resolveModels,
  stageKeys,
  toolRows,
} from "./config.ts";
import { canonicalModel, stages } from "./contracts.ts";
import type { DoctorRequest } from "./doctor.ts";
import type { DOCTOR_MARKS } from "./doctor-fix.ts";
import { movedSays } from "./documents.ts";
import { refreshHealth } from "./health.ts";
import {
  type ActiveLoop,
  type BuildRequest,
  type LoopExecutor,
  NO_PLAN,
  notRunning,
  parseLoop,
} from "./loop.ts";
import { type ContextDetails, objectiveLines, objNotice } from "./notice.ts";
import {
  type AdHocPhase,
  type Objective,
  saveFailure,
  spikeLine,
} from "./objective.ts";
import {
  type Archived,
  type ArchiveInspection,
  archivedObjectives,
  archivedSays,
  archiveObjectiveWorktree,
  inspectArchive,
  namedArchive,
  reattachWorktree,
  restoreArchived,
  retiredSays,
  unfoundSays,
} from "./objective-archive.ts";
import { newObjective } from "./objective-checkout.ts";
import { HOSTED_REFUSAL } from "./objective-child.ts";
import type { ObjectiveSession } from "./objective-host.ts";
import type { InvestigationRunner } from "./objective-investigations.ts";
import {
  type ObjectiveOwner,
  ObjectiveUnavailable,
  ownedElsewhere,
  runningBuild,
} from "./objective-owner.ts";
import { NoPlan } from "./objective-planning.ts";
import {
  findObjective,
  objectiveDigest,
  parseNew,
} from "./objective-session.ts";
import { type SpikeRunner, sweepSpikes } from "./objective-spike.ts";
import {
  type BuildOrder,
  journalPosition,
  loadObjective,
  loadPlan,
  loadSpikes,
  type Order,
  tookBack,
} from "./objective-store.ts";
import { endsWith, liveDigest, objectiveListing } from "./objective-view.ts";
import type { Visits } from "./objective-visits.ts";
import { shownError } from "./refusals.ts";
import { loadedObjective } from "./selection.ts";
import { standingText } from "./status.ts";
import type { Repository } from "./store.ts";

/** A start the user ordered, by `/obj start` or through the hub. */
export interface GoOnRequest {
  until?: string;
  why: string;
  /**
   * What they ordered. The words, if any, approve the plan that waits: `now`
   * one that waited as they gave them, `ahead` whichever waits, and the next
   * one while none does.
   */
  order: Pick<Order, "message" | "at"> & {
    words?: string;
    approves: "now" | "ahead";
  };
  /** Whether what is theirs to judge is ended first, where it keeps the plan. */
  endSpikes?: boolean;
  /**
   * Only a plan is wanted, also where one is installed that could be built: a
   * new one, that is made with what they want changed, and waits for them.
   */
  plan?: { feedback?: string };
  /** Only this one phase of its own, which approves no plan. */
  phase?: AdHocPhase;
  /** What a stop holds for already, by whoever forgets it. */
  build?: BuildRequest;
}

/** What the verbs need from the wiring function's locals. */
export interface OrcaCommandDeps {
  pi: ExtensionAPI;
  getRepo(ctx: ExtensionContext): Promise<Repository>;
  /** The leases this session holds: what changes an objective runs in `during`. */
  owner: Pick<ObjectiveOwner, "during">;
  /**
   * Load objective `key`, or none, and take its lease. Returns why the
   * objective is read-only here, when another session owns it.
   */
  load(repo: Repository, key: string | null): string | undefined;
  /**
   * Send the loaded objective's context message into this session, as a
   * follow-up: the conversation's instructions and the objective. A turn it
   * triggers with when the user `asked`, in the `words` of their command, may
   * start a build: only a command that asks for one sends it so.
   */
  loadContext(
    ctx: ExtensionContext,
    repo: Repository,
    request: string,
    triggerTurn: boolean | Ran,
    said?: string | ContextDetails,
  ): void | Promise<void>;
  /**
   * Provision a new objective's worktree in the background, where research
   * can wait for it.
   */
  provision(repo: Repository, objective: Objective): void;
  /**
   * Goes on with objective `key`: plans it for the user's approval, which
   * `planning` hears, or builds it, which it resolves with; a plan that waited
   * as they gave the command is approved by it. It does nothing once the user
   * approved a plan of it since they `asked`.
   */
  goOn(
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    asked: GoOnRequest,
    planning: (because?: string) => void,
  ): Promise<{ loop: ActiveLoop; approved?: number } | undefined>;
  /**
   * Has the build `loop` of `key` that runs stop where the user's `order` says
   * now, which it returns; without a phase it goes on to the end of the plan.
   */
  moveLimit(
    repo: Repository,
    key: string,
    loop: ActiveLoop,
    order: Omit<BuildOrder, "words">,
  ): string | undefined;
  /** How far the journal of each objective here has come now. */
  position(): Mark | undefined;
  /** Whether this session instance has ended: what it cut short is no news. */
  over(): boolean;
  /** The planning pass this session runs for objective `key`. */
  planning(key: string): { stop(): void } | undefined;
  /** The investigations this session runs: an archive stops the objective's first. */
  investigations: Pick<InvestigationRunner, "of" | "stop">;
  /** The loops this session runs, by objective key. */
  loops: Pick<LoopExecutor, "start" | "active" | "ask" | "cancel" | "forget">;
  /** The spikes this session runs: an archive stops the objective's first. */
  spikes: Pick<SpikeRunner, "active" | "stop" | "end">;
  /** The one objective this session is for, when a hub hosts it. */
  hosted(): string | undefined;
  /** Whether the model here can create an objective: only the hub's can. */
  hub(): boolean;
  /** The objectives' sessions as the user goes in and out of them; none outside a terminal. */
  visits(): Pick<Visits, "enter" | "current"> | undefined;
  /**
   * The user closed the session of an objective or archived it: what ended
   * there before waits no more, also when a reload overtook the command.
   * Returns the problems its session told of that nobody read: say them,
   * and then call `saidProblems`, which takes them off.
   */
  retire(repo: Repository, key: string): string[];
  saidProblems(repo: Repository, key: string): void;
  /** Objective `key` was opened in this conversation: what its session left unread is read, and `say` gets what nothing shows. */
  opened(
    repo: Repository,
    key: string,
    say: (level: "info" | "warning" | "error", text: string) => void,
  ): void;
  /**
   * Whether objective `key` is opened as a room although it is loaded here:
   * the host runs a session of it, or keeps an ended one while this
   * session does not own the objective, which it then has only to read.
   */
  keeps(repo: Repository, key: string): boolean;
  /** Tells the host of a new objective, for whenever its session starts. */
  created(repo: Repository, key: string): void;
  /** Why this Pi runs no objective's session, the one in `worktree`. */
  refused(repo: Repository, worktree: string): Promise<string | undefined>;
  /** The running session of objective `key`, which this Pi hosts. */
  session(
    repo: Repository,
    key: string,
  ):
    | Pick<ObjectiveSession, "stop" | "work" | "beside" | "settingUp">
    | undefined;
  /** The loaded objective's key, for completion, which has no context. */
  loadedKey: () => string | undefined;
  /** The loaded objective's spikes that wait for the user's judgement, for completion. */
  waitingSpikes: () => string[];
  /** `/orca init` and `/health`: what health has to fix, and the fix of one. */
  doctor(ctx: ExtensionContext, request: DoctorRequest): Promise<void>;
  /** The ids `/health` takes, for completion, which has no context. */
  healthIds(): Promise<string[]>;
  /**
   * The model and thinking values all of `rows` accept, each on `harness`
   * or else the harness it is stored on, for argument completion, which
   * gets no context of its own. Empty before a session starts.
   */
  rowChoices(
    rows: readonly ConfigRow[],
    harness?: Harness,
  ): Promise<{ models: string[]; thinking: string[] }>;
}

/** `/obj new`'s own way to an objective, for whatever else starts one for the user. */
export type CreateObjective = (
  ctx: ObjContext,
  repo: Repository,
  idea: string,
  base: string | undefined,
  title?: string,
) => Promise<Objective | undefined>;

/** What `/obj` does that a tool does too, when the user asks a model for it. */
export interface ObjActions {
  create: CreateObjective;
  /** Where objective `key` stands, as `/obj status` says it. */
  standing(repo: Repository, key: string): Promise<string>;
  /** What archiving objective `key` would do, for a session in `cwd`; throws why it cannot be. */
  inspect(
    repo: Repository,
    key: string,
    cwd: string,
  ): Promise<ArchiveInspection>;
  /**
   * Archives objective `key`, from a turn of this session, which so waits for
   * no idle. Returns what the notice in the chat says; throws why not. `signal`
   * stops it until the objective's session is ended, and not after.
   */
  archive(
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    signal?: AbortSignal,
  ): Promise<string>;
  /** Restores the archived `objective`, as `archive` archives one. */
  restore(repo: Repository, objective: Objective): Promise<string>;
  /** Adds back the worktree of `objective` where it is missing; whether it was. */
  addWorktree(
    ctx: ExtensionContext,
    repo: Repository,
    objective: Objective,
  ): Promise<boolean>;
  /**
   * Ends the session this Pi hosts for `objective`. While something runs there
   * it does so only to `stop` that too: else `runs` says what does.
   */
  close(
    ctx: ExtensionContext,
    repo: Repository,
    objective: Objective,
    stop: boolean,
  ): Promise<{ closed: boolean; says: string; runs?: string }>;
  /**
   * Ends spike `id` for the user, unjudged. One this session runs is stopped
   * through the runner's own stop, so it is recorded as abandoned and its
   * worktree goes as any ended spike's does; one that waits for their
   * judgement is ended without one, whichever session ran it. `say` hears
   * what they are told. Resolves with what the conversation, which waits for
   * its findings, has to know, or with nothing when there was none to end.
   */
  endSpike(
    repo: Repository,
    key: string,
    id: string,
    say: (text: string, level: "info" | "warning") => void,
  ): Promise<{ told: string; row: string } | undefined>;
}

export const NO_OBJECTIVE =
  "No objective in this conversation. Go into one with /obj open, or start one with /obj new <idea>.";

/** What `/obj` needs of a context: a command's has it, and so can any other. */
export type ObjContext = ExtensionContext &
  Pick<ExtensionCommandContext, "waitForIdle">;

/** How often a wait for the model looks: an ended compaction has no event. */
const IDLE_MS = 50;

/** `ctx` for a `/obj` that is called, by a room, and that nobody typed to Pi. */
export const asObjContext = (ctx: ExtensionContext): ObjContext =>
  Object.create(ctx, {
    waitForIdle: {
      value: async () => {
        while (!ctx.isIdle()) await setTimeout(IDLE_MS);
      },
    },
  });

export function requireUI(ctx: ExtensionContext): void {
  if (!ctx.hasUI)
    throw new Error("Orca approval requires an extension-owned interactive UI");
}

/** The first word of `/orca config <target> …`: one stage or tool row, every one of them, or the default rows. */
export const configTargets = [
  ...stages,
  ...toolRows,
  "all",
  "default",
] as const;
const CONFIG_USAGE = "<stage>|all|default [<harness>] [<model> [<thinking>]]";
type ConfigTarget = (typeof configTargets)[number];
export function isConfigTarget(word: string): word is ConfigTarget {
  return (configTargets as readonly string[]).includes(word);
}
/** The rows `/orca config <target>` writes: `all` is every row but the default. */
export function configRows(target: ConfigTarget): Array<{
  name: ConfigRow;
  keys: RowKeys;
}> {
  if (target === "default") return [{ name: "default", keys: defaultKeys }];
  const names = target === "all" ? [...stages, ...toolRows] : [target];
  return names.map((name) => ({ name, keys: stageKeys(name) }));
}

/** What of `/orca config` is to be another; `rows` are the ones `harness`, `model` and `thinking` are for. */
export interface ConfigChanges {
  rows?: ConfigTarget;
  /** `inherit` for the default row's, which only the other rows can take. */
  harness?: Harness | typeof INHERIT;
  model?: string;
  thinking?: string;
  checksAtOnce?: number;
}

/**
 * Saves `changes`, all of them in one write or, where one of them is not
 * offered, none, which it throws. Returns the settings that were reset by it:
 * a model or thinking level that a row's new harness does not offer.
 */
export function saveConfig(
  ctx: ExtensionContext,
  repo: Repository,
  { rows, harness, model: typed, thinking, checksAtOnce }: ConfigChanges,
): string[] {
  const current = resolveModels(ctx, repo);
  // Every row of the target is checked, each against what its own
  // harness offers, before any of them is written.
  const changes: Array<[string, string]> =
    checksAtOnce === undefined ? [] : [[checksAtOnceKey, `${checksAtOnce}`]];
  const refusals: string[] = [];
  for (const { name, keys } of rows === undefined ? [] : configRows(rows)) {
    const inherits = name !== "default";
    const on =
      harness === INHERIT
        ? current.harnesses.default
        : (harness ?? current.harnesses[name]);
    if (harness === INHERIT && !inherits)
      refusals.push(`${name}: it is what the others inherit from`);
    else if (harness !== undefined) changes.push([keys.harness, harness]);
    if (typed !== undefined) {
      const offered = modelChoices(ctx, on, inherits);
      const model = on === "pi" ? canonicalModel(typed) : typed;
      if (offered.options.includes(model)) changes.push([keys.model, model]);
      else
        refusals.push(
          `${name}: unknown model "${typed}" on ${on}; expected ${offered.default} or one of its models`,
        );
    }
    if (thinking !== undefined) {
      const offered = thinkingChoices(on, inherits);
      if (offered.options.includes(thinking))
        changes.push([keys.thinking, thinking]);
      else
        refusals.push(
          `${name}: unknown thinking level "${thinking}" on ${on}; expected one of ${offered.options.join(", ")}`,
        );
    }
  }
  if (refusals.length)
    throw new UsageError(`${refusals.join("\n")}\nNothing was saved.`);
  return setSettings(ctx.cwd, configDefinition(ctx, repo), changes);
}

export function createObjCommand(
  deps: Omit<OrcaCommandDeps, "doctor" | "rowChoices" | "healthIds">,
): DefinedCommand<ObjContext> & ObjActions {
  const {
    pi,
    getRepo,
    owner,
    load,
    loadContext,
    provision,
    goOn,
    moveLimit,
    position,
    over,
    planning,
    investigations,
    loops,
    spikes,
    hosted,
    hub,
    visits,
    refused,
    session,
    loadedKey,
    waitingSpikes,
  } = deps;

  /**
   * Runs `act`, a command that changes the loaded objective, as its owner.
   * Says why not when none is loaded or another session owns it. A command that
   * waits for the model waits before this: what is loaded is decided, and
   * claimed, only once it acts.
   */
  const onLoaded = async (
    ctx: ObjContext,
    what: string,
    act: (repo: Repository, key: string) => Promise<void>,
  ): Promise<void> => {
    const repo = await getRepo(ctx);
    const key = loadedObjective(repo);
    if (!key) {
      ctx.ui.notify(NO_OBJECTIVE, "info");
      return;
    }
    try {
      await owner.during(repo, key, what, () => act(repo, key));
    } catch (error) {
      if (!(error instanceof ObjectiveUnavailable)) throw error;
      ctx.ui.notify(error.message, "error");
    }
  };

  /**
   * What archiving objective `key` would do, for a session in `cwd`; throws why
   * it cannot be archived now: an executor runs it here or holds its lock, it is
   * planned, or a spike of it waits for the user's judgement. Changes nothing.
   */
  const inspect: ObjActions["inspect"] = async (repo, key, cwd) => {
    if (loops.active.has(key))
      throw new Error(
        // In a room, `/obj stop` is that room's objective's.
        visits()?.current === undefined
          ? "Not archived: a build of this objective is running here. /obj stop stops it."
          : "Not archived: a build of that objective is running in the chat outside this room. /obj stop stops it from there.",
      );
    try {
      return await inspectArchive(pi, repo, key, cwd);
    } catch (error) {
      throw new Error(`Not archived: ${errorMessage(error)}`);
    }
  };

  /**
   * Archives what `inspection` found. It asks nothing: once no build can start
   * any more, it ends the session this Pi hosts for the objective, which owns
   * it, or waits until this one is `idle`, archives it, clears the session
   * pointer, and says what went, what is kept and how to undo it, which it
   * returns. A build that started meanwhile refuses the archive, and goes on.
   */
  const carryOut = async (
    ctx: ExtensionContext,
    repo: Repository,
    inspection: ArchiveInspection,
    from: ReturnType<typeof now>,
    idle: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<string> => {
    const { key } = inspection.objective;
    let archived: Archived;
    try {
      archived = await archiveObjectiveWorktree(pi, repo, inspection, {
        within: async (archive) => {
          signal?.throwIfAborted();
          const hosting = session(repo, key);
          if (hosting) await hosting.stop();
          else await idle();
          return owner.during(repo, key, "/obj archive", async () => {
            await spikes.stop(key, "The objective was archived");
            const investigating = investigations.of(key);
            investigations.stop(key);
            await Promise.allSettled(investigating.map(({ done }) => done));
            return archive();
          });
        },
      });
    } catch (error) {
      throw new Error(`Orca could not archive it: ${errorMessage(error)}`);
    }
    if (loadedObjective(repo) === key) load(repo, null);
    // What ended there waits for nobody: it can be neither opened nor seen.
    // A problem its session's stop ran into is still said, and waits on
    // where this context can say nothing more: a reload replaced it.
    const raised = deps.retire(repo, key);
    try {
      for (const problem of raised) ctx.ui.notify(problem, "warning");
      deps.saidProblems(repo, key);
    } catch {
      // Unread still: the hub that is there has it.
    }
    const { objective } = inspection;
    if (visits()?.current === key) {
      if (movable(from)) leaveRoom();
      else
        ctx.ui.notify(
          `${objective.title} is archived: /hub goes to the hub`,
          "info",
        );
    }
    await refreshWorktrees(pi, ctx.cwd).catch(() => undefined);
    const says = archivedSays(inspection, archived);
    objNotice(pi, says, "success");
    const { checks, unfound } = archived;
    const more: string[] = [];
    if (checks) {
      void refreshHealth();
      more.push(retiredSays(objective, checks));
      objNotice(pi, more[0], "kept" in checks ? "warning" : "info", undefined, {
        closed: retiredSays(objective, checks, 3).split("\n", 1)[0],
      });
    }
    if (unfound) {
      const stay = unfoundSays(objective, unfound);
      more.push(stay);
      objNotice(pi, stay, "info", undefined, {
        closed: unfoundSays(objective, unfound, 3),
      });
    }
    return [says, ...more].join("\n");
  };

  /** `/obj archive` on the loaded objective or the one named. */
  const archive = async (
    ctx: ObjContext,
    repo: Repository,
    key: string,
  ): Promise<void> => {
    const from = whenGiven();
    let inspection: ArchiveInspection;
    try {
      inspection = await inspect(repo, key, ctx.cwd);
    } catch (error) {
      ctx.ui.notify(shownError(errorMessage(error)), "warning");
      return;
    }
    try {
      await carryOut(ctx, repo, inspection, from, () => ctx.waitForIdle());
    } catch (error) {
      ctx.ui.notify(shownError(errorMessage(error)), "error");
    }
  };

  /** Restores the archived `objective`: its branch. Returns what it says of it. */
  const restore: ObjActions["restore"] = async (
    repo,
    { key, title, branch, slug },
  ) => {
    try {
      await owner.during(repo, key, "/obj archive", () =>
        restoreArchived(pi, repo, key),
      );
    } catch (error) {
      throw new Error(`Orca could not restore it: ${errorMessage(error)}`);
    }
    const says = `Restored ${title} · ${branch}\n/obj open ${slug} adds its worktree back`;
    objNotice(pi, says, "success", undefined, {
      closed: `Restored ${title}\n/obj open ${slug} adds its worktree back`,
    });
    return says;
  };
  /**
   * `/obj archive --undo [slug]`: the archived objective named (or picked),
   * its branch recreated; the next `/obj open` adds the worktree back.
   */
  const undoArchive = async (
    ctx: ObjContext,
    repo: Repository,
    ref: string | undefined,
  ): Promise<void> => {
    const archived = archivedObjectives(repo);
    let objective: Objective | undefined;
    if (ref !== undefined) {
      try {
        objective = namedArchive(repo, ref);
      } catch (error) {
        ctx.ui.notify(errorMessage(error), "error");
        return;
      }
      if (!objective) {
        ctx.ui.notify(`No archived objective named ${ref}.`, "info");
        return;
      }
    }
    if (!objective) {
      if (!archived.length) {
        ctx.ui.notify("No archived objectives.", "info");
        return;
      }
      if (
        withoutTerminal(
          ctx,
          `Name the one to restore: /obj archive --undo <slug>, one of ${archived.map((o, i) => (archived.findIndex((a) => a.slug === o.slug) === i ? o.slug : o.key)).join(", ")}.`,
        )
      )
        return;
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
      await restore(repo, objective);
    } catch (error) {
      ctx.ui.notify(errorMessage(error), "warning");
    }
  };

  /** The objective `ref` names, unless it is archived; else says why not. */
  const named = (
    ctx: ExtensionContext,
    repo: Repository,
    ref: string,
  ): Objective | undefined => {
    let found: Objective | undefined;
    try {
      found = findObjective(repo, ref);
    } catch (error) {
      ctx.ui.notify(errorMessage(error), "error");
      return undefined;
    }
    if (!found)
      ctx.ui.notify(
        `No objective named ${ref}. Open /obj open to pick one.`,
        "info",
      );
    else if (found.archive)
      ctx.ui.notify(
        `Objective ${found.title} is archived (${found.archive.outcome}).`,
        "info",
      );
    else return found;
    return undefined;
  };

  /**
   * Goes into the session of `objective`, which the user asked for at `from`:
   * one who went on with something else meanwhile stays there, and reads what
   * was `told` and how to go in. Returns why this Pi cannot run it, if so.
   */
  const goIn = async (
    ctx: ObjContext,
    repo: Repository,
    objective: Objective,
    from: ReturnType<typeof now>,
    { told, prepare }: { told: string; prepare?(): Promise<void> },
  ): Promise<string | undefined> => {
    const rooms = visits();
    if (!rooms)
      return `Objectives are opened in the terminal; here, start Pi in the worktree: cd ${objective.worktree} && pi`;
    const why = await refused(repo, objective.worktree);
    if (why !== undefined) return why;
    if (movable(from)) rooms.enter(repo, objective.key, { prepare });
    else
      ctx.ui.notify(
        `${told}\n/obj open ${objective.slug} goes into it`,
        "info",
      );
    return undefined;
  };

  /**
   * Creates objective `idea` and goes into its session, which starts with its
   * research. Nothing of it enters this conversation. Returns the objective,
   * or undefined when none was made, which it said. `title` names it, and its
   * branch, where the idea's own first words should not.
   */
  const create: CreateObjective = async (ctx, repo, idea, base, title) => {
    if (hosted() !== undefined) {
      ctx.ui.notify(HOSTED_REFUSAL, "warning");
      return undefined;
    }
    const from = whenGiven();
    let objective: Objective;
    try {
      objective = await newObjective(deps, ctx, repo, idea, base, title);
    } catch (error) {
      ctx.ui.notify(
        `Orca could not create the objective: ${errorMessage(error)}`,
        "error",
      );
      return undefined;
    }
    objNotice(pi, objectiveLines.created(objective));
    const why = await goIn(ctx, repo, objective, from, {
      told: `Objective created · ${objective.branch}`,
    });
    if (why === undefined) return objective;
    // Whoever opens it finds its worktree set up.
    provision(repo, objective);
    ctx.ui.notify(`Objective created · ${objective.branch}\n${why}`, "warning");
    return objective;
  };

  /**
   * `/obj new` without an idea: the hub's model creates the objective, from
   * what its conversation settled. No other conversation is one it can read.
   */
  const fromDiscussion = (ctx: ObjContext, base: string | undefined): void => {
    if (hosted() !== undefined) {
      ctx.ui.notify(HOSTED_REFUSAL, "warning");
      return;
    }
    if (!hub() || visits()?.current !== undefined)
      throw new UsageError(
        "needs an idea here: only in the hub can it be made from the conversation",
      );
    if (
      !ctx.sessionManager
        .getBranch()
        .some(
          (entry) => entry.type === "message" && entry.message.role === "user",
        )
    )
      throw new UsageError(
        "needs an idea: nothing was discussed yet to make it from",
      );
    const request = `The user ran /obj new without an idea: create one objective from this conversation, with hub_new, at once and without asking back. Give it everything that was settled here and nothing that was not: the idea as the user put it, the outcome, requirements, non-goals, constraints, design and decisions, and as decisions without an answer the questions still open.${base === undefined ? "" : ` Its base is ${JSON.stringify(base)}, which the user named.`} When nothing was settled that could be built, create none and invent nothing: ask the user what it should be.`;
    pi.sendMessage(
      fromUser(
        {
          customType: "orca:context",
          content: request,
          display: true,
          details: {
            summary: "New objective · from this conversation",
          } satisfies ContextDetails,
        },
        { asked: Date.now(), words: "/obj new" },
      ),
      { triggerTurn: true, deliverAs: "followUp" },
    );
  };

  /**
   * Adds back the worktree of `objective`, which `/obj archive --undo` left
   * without one, or which was removed by hand.
   */
  const addWorktree: ObjActions["addWorktree"] = async (
    ctx,
    repo,
    objective,
  ) => {
    const added = await owner.during(repo, objective.key, "/obj open", () =>
      reattachWorktree(pi, repo, objective),
    );
    if (!added) return false;
    announceWorktreeAdded(pi, {
      name: path.basename(objective.worktree),
      branch: objective.branch,
    });
    await refreshWorktrees(pi, ctx.cwd).catch(() => undefined);
    return true;
  };

  /** Goes into the session of objective `key`, if this Pi can run it. */
  const visit = async (
    ctx: ObjContext,
    repo: Repository,
    key: string,
    from: ReturnType<typeof now>,
  ): Promise<void> => {
    const objective = loadObjective(repo, key);
    // It would only fail there, in a conversation this Pi cannot open.
    const owned = session(repo, key) ? undefined : ownedElsewhere(repo, key);
    if (owned !== undefined) {
      ctx.ui.notify(owned, "warning");
      return;
    }
    const why = await goIn(ctx, repo, objective, from, {
      told: `You went on meanwhile, so ${objective.title} was not opened`,
      prepare: async () => {
        await addWorktree(ctx, repo, objective);
      },
    });
    if (why !== undefined) ctx.ui.notify(why, "warning");
  };

  const open: Verb<ObjContext> = {
    usage: "[slug]",
    description:
      "pick an objective (or name its slug) and go into its session, starting it when none runs",
    run: async (rest, ctx) => {
      if (rest.length > 1) throw new UsageError("takes at most a slug");
      let from = whenGiven();
      const repo = await getRepo(ctx);
      let key = rest[0] ?? hosted();
      if (key === undefined) {
        const { objectives } = await objectiveListing(pi, repo);
        const choices = objectives.map((o) => ({
          value: o.key,
          label: `${o.current ? "◆ " : ""}${o.title}`,
          description: `${standingText(o.standing)} · ${o.state}`,
        }));
        if (!choices.length) {
          ctx.ui.notify(
            "No objectives. Use /obj new <idea> to start one.",
            "info",
          );
          return;
        }
        if (
          withoutTerminal(
            ctx,
            `Name the one to open: /obj open <slug>, one of ${choices.map(({ value }) => loadObjective(repo, value).slug).join(", ")}.`,
          )
        )
          return;
        // Whoever picks one means it, whatever they did until it came up.
        from = now();
        const picked = await pick(ctx, {
          title: "Orca objectives",
          options: choices,
        });
        if (!picked) return;
        key = picked.value;
      } else {
        const found = named(ctx, repo, key);
        if (!found) return;
        key = found.key;
      }
      if (hosted() !== undefined && key !== hosted()) {
        ctx.ui.notify(HOSTED_REFUSAL, "warning");
        return;
      }
      // A session the host has is gone into, also of the objective that is
      // loaded here, as after a switch into its worktree: a running one, and
      // one that ended, whose room has what it left unread, unless this
      // session owns the objective, whose conversation is then this one.
      if (key !== loadedObjective(repo) || deps.keeps(repo, key)) {
        await visit(ctx, repo, key, from);
        return;
      }
      // This conversation's own objective: asked for from another one's
      // room, the user goes out to it, so that what they type next is its.
      if (movable(from)) leaveRoom();
      await ctx.waitForIdle();
      // Selecting reads it whole, before its worktree is touched: one that
      // cannot be read leaves the session on the objective it had.
      let readOnly: string | undefined;
      try {
        readOnly = load(repo, key);
      } catch (error) {
        ctx.ui.notify(errorMessage(error), "error");
        return;
      }
      // What a session the host had of it left unread is opened by this,
      // and said as its room would say it.
      deps.opened(repo, key, (level, text) => ctx.ui.notify(text, level));
      const objective = loadObjective(repo, key);
      try {
        if (readOnly === undefined && (await addWorktree(ctx, repo, objective)))
          provision(repo, objective);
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
        `Loaded · ${records.objective.title}`,
      );
      ctx.ui.notify(digest, "info");
      if (readOnly !== undefined) ctx.ui.notify(readOnly, "warning");
    },
  };
  const closeSession: ObjActions["close"] = async (
    ctx,
    repo,
    { key, title, slug },
    stop,
  ) => {
    const running = session(repo, key);
    if (!running)
      return {
        closed: false,
        says:
          key === loadedObjective(repo)
            ? `${title} is this conversation's own: /quit ends it`
            : (ownedElsewhere(repo, key) ?? `No session of ${title} runs`),
      };
    // Read right before it acts: what runs now is what is said or ended.
    const runs = [...endsWith(repo, key, running).values()].join(" and ");
    if (runs && !stop) {
      const build = runningBuild(repo, key);
      return {
        closed: false,
        runs,
        says: [
          `Not closed: the session of ${title} is running ${runs}.`,
          `/obj close ${slug} --stop stops that and closes it. The conversation and what is done are kept${build === undefined ? "" : ", and /obj start goes on with the build"}.`,
        ].join("\n"),
      };
    }
    // They end it themselves: what ended there before is read. Said
    // before the wait too, which a reload may not outlast with its hub.
    deps.retire(repo, key);
    await running.stop();
    const raised = deps.retire(repo, key);
    // As `/obj stop` does: what they had ordered begins nothing any more.
    const { stood, failed } = stop
      ? await deps.owner
          .during(repo, key, "/obj close", async () => tookBack(repo, key))
          .catch((error) => ({ stood: false, failed: errorMessage(error) }))
      : {};
    const says = [
      `Closed the session of ${title}${runs ? `, which stopped ${runs}` : ""}${stood ? ". Your approval in advance is taken back" : ""}`,
      ...(failed ? [failed] : []),
    ].join("\n");
    // Inside it, the conversation says that it ended.
    if (visits()?.current !== key) ctx.ui.notify(says, "info");
    // What the stop itself ran into is no news that a close settles.
    // A context that a reload replaced says nothing: they stay unread.
    for (const problem of raised) ctx.ui.notify(problem, "warning");
    deps.saidProblems(repo, key);
    return { closed: true, says };
  };
  /**
   * `/obj close`: ends the session this Pi hosts for an objective. It asks
   * nothing: while something runs there it refuses, says what, and names the
   * `--stop` that ends that too.
   */
  const close: Verb<ObjContext> = {
    usage: "[slug] [--stop]",
    description:
      "close the background session of an objective; its conversation and its records stay. While something runs there it refuses, and --stop ends that too",
    run: async (rest, ctx) => {
      const stop = rest.includes("--stop");
      const names = rest.filter((word) => word !== "--stop");
      if (names.length > 1 || names.some((word) => word.startsWith("--")))
        throw new UsageError("takes at most a slug, and --stop");
      if (hosted() !== undefined) {
        ctx.ui.notify(HOSTED_REFUSAL, "warning");
        return;
      }
      const repo = await getRepo(ctx);
      const [ref] = names;
      if (ref === undefined) {
        ctx.ui.notify(
          "Name the objective whose session to close: /obj close <slug>. The o view lists them.",
          "info",
        );
        return;
      }
      const objective = named(ctx, repo, ref);
      if (!objective) return;
      const { closed, says, runs } = await closeSession(
        ctx,
        repo,
        objective,
        stop,
      );
      if (!closed) ctx.ui.notify(says, runs ? "warning" : "info");
    },
  };

  const endSpike: ObjActions["endSpike"] = async (repo, key, id, say) => {
    let running = spikes.active.get(`${key}/${id}`);
    // The turn of one the user judges is over but for its cleanup, and it
    // waits after that: ended then, as one that waits.
    if (running?.ending() && running.spike.judge) {
      await running.done.catch(() => undefined);
      running = undefined;
    }
    if (!running) {
      const recorded = () => loadSpikes(repo, key).find((s) => s.id === id);
      // One whose session is gone is settled first: with what it had found
      // it waits, and is ended here as one that waits.
      if (recorded()?.state === "running")
        try {
          const kept = await sweepSpikes(ownedExec, repo, key);
          if (kept.length) say(kept.join("\n"), "warning");
        } catch (error) {
          say(
            `Spike ${id} could not be settled: ${errorMessage(error)}`,
            "warning",
          );
        }
      const spike = recorded();
      if (spike?.state === "waiting") {
        const ended = await spikes.end({ exec: ownedExec, repo }, key, id);
        say(
          `Spike ${id} ended without a judgement${ended.outcome.problem ? `; its scratch worktree ${ended.spike.worktree} is kept (${ended.outcome.problem})` : ""}`,
          ended.outcome.problem ? "warning" : "info",
        );
        return {
          told: `The user ended spike ${id} without judging it: what it found stands as findings, and says nothing of what they make of it.${
            saveFailure(ended.spike) && ended.spike.worktree
              ? ` Its code could not be saved (${saveFailure(ended.spike)}), so its scratch worktree ${ended.spike.worktree} is kept.`
              : ended.spike.ref
                ? ` ${ended.spike.refEarlier ? "An earlier state of its code" : "Its code"} is kept on ${ended.spike.ref}, for reference only.`
                : ""
          } Do not start it again unless they ask.`,
          row: `${id} ended`,
        };
      }
      say(
        spike === undefined
          ? `The loaded objective has no spike ${id}.`
          : spike.state === "running"
            ? `Spike ${id} is not running in this session: the one that runs it can stop it.`
            : `Spike ${id} has ended already (${spikeLine(spike)}).`,
        "info",
      );
      return undefined;
    }
    if (running.ending()) {
      say(`Spike ${id} is ending already.`, "info");
      return undefined;
    }
    running.stop("Stopped by the user");
    say(`Spike ${id} stopping`, "info");
    // The runner tells the user of an end that could not be recorded; the
    // conversation still has to know that no findings come.
    const recorded = await running.done.catch(() => undefined);
    const code =
      recorded && saveFailure(recorded) && recorded.worktree
        ? ` What it had written could not be saved (${saveFailure(recorded)}), so its scratch worktree ${recorded.worktree} is kept${recorded.ref ? `; ${recorded.ref} holds an earlier state of it` : ""}.`
        : recorded?.ref
          ? ` What it had written is kept on ${recorded.ref}, for reference only.`
          : "";
    return {
      told: `${
        recorded && recorded.state !== "abandoned"
          ? running.spike.turns
            ? // A later turn: what the turns before found is still its answer.
              `The user stopped spike ${id} in a later turn, and ended it without judging it: what it had found before stands (${spikeLine(recorded)}), and says nothing of what they make of it.`
            : `The user stopped spike ${id} in its first turn, without judging it: what it had noted by then is kept (${spikeLine(recorded)}), and may be unfinished.`
          : `The user stopped spike ${id} before it had an answer: its question is still open.`
      }${code}${recorded ? "" : " Its end could not be fully recorded; the next spike or an archive settles it."} Do not start it again unless they ask.`,
      row: `${id} stopped`,
    };
  };
  /** `/obj spike stop <S<n>>`: `endSpike`, and the conversation told. */
  const stopSpike = async (
    ctx: ObjContext,
    repo: Repository,
    key: string,
    id: string,
  ): Promise<void> => {
    const ended = await endSpike(repo, key, id, (text, level) =>
      ctx.ui.notify(text, level),
    );
    if (ended && loadedObjective(repo) === key)
      await loadContext(ctx, repo, ended.told, false, ended.row);
  };
  /** Where objective `key` stands, as `/obj status` says it. */
  const standing = async (repo: Repository, key: string): Promise<string> => {
    // What the disk cannot say: that a build of this session is to stop.
    const digest = await liveDigest(
      pi,
      repo,
      key,
      loops.active.get(key)?.stopping() !== undefined,
    );
    // One this Pi hosts is not somebody else's.
    const readOnly = session(repo, key) ? undefined : ownedElsewhere(repo, key);
    return readOnly === undefined ? digest : `${digest}\n${readOnly}`;
  };
  const status: Verb<ObjContext> = {
    usage: "[slug]",
    description:
      "report an objective's state, phases and open decisions: this conversation's, or the one named",
    run: async (rest, ctx) => {
      if (rest.length > 1) throw new UsageError("takes at most a slug");
      const repo = await getRepo(ctx);
      const key =
        rest[0] === undefined
          ? loadedObjective(repo)
          : named(ctx, repo, rest[0])?.key;
      if (rest[0] !== undefined && key === undefined) return;
      if (key) {
        ctx.ui.notify(await standing(repo, key), "info");
        return;
      }
      ctx.ui.notify(NO_OBJECTIVE, "info");
    },
  };

  const command: DefinedCommand<ObjContext> = defineCommand({
    name: "obj",
    description:
      "Create, open, plan, build, inspect and archive objectives: /obj <verb>",
    help: (text, ctx, error) => {
      ctx.ui.notify(text, error === undefined ? "info" : "error");
    },
    bare: {
      description:
        "open the objectives view, as o does; without a terminal, say the status",
      run: async (ctx) => {
        if (ctx.mode !== "tui") return status.run([], ctx, "");
        if (!openMode(OBJ_VIEW))
          ctx.ui.notify(
            "The objectives view cannot open over what is on screen now. /obj status says where this one is.",
            "warning",
          );
      },
    },
    verbs: {
      new: {
        usage: "[--base <ref>] [idea]",
        description:
          "create an objective: branch feature/<slug>, worktree orca-<slug>, research and discussion; in the hub, without an idea, from what was discussed there",
        run: async (_rest, ctx, raw) => {
          let parsed: ReturnType<typeof parseNew>;
          try {
            parsed = parseNew(raw);
          } catch (error) {
            throw new UsageError(errorMessage(error));
          }
          if (parsed.idea === "") {
            fromDiscussion(ctx, parsed.base);
            return;
          }
          const repo = await getRepo(ctx);
          await create(ctx, repo, parsed.idea, parsed.base);
        },
      },
      open,
      close,
      start: {
        usage: "[--until P<n>] [instructions]",
        description:
          "take the objective forward: plan it for your approval, approve and build the plan that waits before you, or build the approved plan, one commit per phase; instructions build one small phase of their own",
        run: async (rest, ctx) => {
          const given = Date.now();
          let parsed: ReturnType<typeof parseLoop>;
          try {
            parsed = parseLoop(rest);
          } catch (error) {
            throw new UsageError(errorMessage(error));
          }
          const { until, instructions } = parsed;
          const line = ["/obj start", ...rest].join(" ");
          // Looked at before any wait, in which that build may end or be stopped.
          const mark = position();
          const running = instructions
            ? undefined
            : loops.active.get(loadedKey() ?? "");
          if (running) {
            try {
              const { key } = running;
              const repo = await getRepo(ctx);
              const until = moveLimit(repo, key, running, {
                message: randomUUID(),
                at: mark?.get(key) ?? journalPosition(repo, key),
                until: parsed.until,
              });
              ctx.ui.notify(movedSays(until), "info");
            } catch (error) {
              ctx.ui.notify(errorMessage(error), "error");
            }
            return;
          }
          const asked = loadedObjective(await getRepo(ctx));
          // Instructions are the model's to act on, queued behind its turn.
          const waits = !instructions && asked !== undefined;
          let build: BuildRequest | undefined;
          try {
            // From here on `/obj stop` stops it.
            if (waits) build = loops.ask(asked);
          } catch (error) {
            ctx.ui.notify(errorMessage(error), "error");
            return;
          }
          const start = () =>
            onLoaded(ctx, "/obj start", async (repo, key) => {
              requireUI(ctx);
              if (instructions) {
                if (!loadPlan(repo, key)) {
                  ctx.ui.notify(NO_PLAN, "error");
                  return;
                }
                // The session writes the ad-hoc phase, then starts the build.
                await loadContext(
                  ctx,
                  repo,
                  `The user ran /obj start${until ? ` --until ${until}` : ""} with instructions: ${JSON.stringify(instructions)}. Write one ad-hoc phase from them (title, goal, 1–3 acceptance commands) and call obj_start with it${until ? ` and until ${until}` : ""}.`,
                  { asked: given, words: line, mark },
                  "Build · writing the ad-hoc phase",
                );
                return;
              }
              try {
                const built = await goOn(
                  ctx,
                  repo,
                  key,
                  {
                    until,
                    why: "The user ran /obj start.",
                    order: {
                      message: randomUUID(),
                      at: mark?.get(key) ?? journalPosition(repo, key),
                      words: line,
                      approves: "now",
                    },
                    build: key === asked ? build : undefined,
                  },
                  (because) => {
                    if (because !== undefined)
                      ctx.ui.notify(`Planning again: ${because}`, "info");
                  },
                );
                if (built)
                  ctx.ui.notify(
                    `Build started · ${built.loop.phases.join(", ") || "final acceptance"}`,
                    "info",
                  );
              } catch (error) {
                // Why no plan validated is told already.
                if (!(error instanceof NoPlan) && !over())
                  ctx.ui.notify(shownError(errorMessage(error)), "error");
              }
            });
          try {
            if (!instructions) await ctx.waitForIdle();
            await start();
          } finally {
            if (asked && build) loops.forget(asked, build);
          }
        },
      },
      stop: {
        usage: "[now]",
        description:
          "stop the running build after its current phase, or with now at its next checkpoint; else the planning, else the investigations. The objective stays, and /obj start goes on with it",
        run: async (rest, ctx) => {
          if (rest.length > 1 || (rest[0] !== undefined && rest[0] !== "now"))
            throw new UsageError("takes at most now");
          const now = rest[0] === "now";
          const repo = await getRepo(ctx);
          const key = loadedObjective(repo);
          if (!key) {
            ctx.ui.notify(NO_OBJECTIVE, "info");
            return;
          }
          const loop = loops.active.get(key);
          const starting = !loop && loops.cancel(key);
          // Such a start may wait for its turn while the objective is planned.
          const pass = loop ? undefined : planning(key);
          /** What they had ordered by now builds nothing any more: said last, once it is stopped. */
          const withdraw = () => {
            const { stood, failed } = tookBack(repo, key);
            if (failed) ctx.ui.notify(failed, "error");
            return stood;
          };
          if (starting || pass) {
            pass?.stop();
            ctx.ui.notify(
              starting
                ? "Stopping the build before it begins…"
                : "Stopping the planning…",
              "info",
            );
            withdraw();
            return;
          }
          if (!loop && investigations.stop(key)) {
            ctx.ui.notify("Stopping what is investigated…", "info");
            withdraw();
            return;
          }
          if (!loop) {
            // A loop belongs to its owner, who alone can stop it.
            const elsewhere = ownedElsewhere(repo, key);
            const back = !elsewhere && withdraw();
            ctx.ui.notify(
              elsewhere ??
                (back
                  ? "Your approval in advance is taken back: the next plan waits for you."
                  : notRunning(loadPlan(repo, key))),
              "info",
            );
            return;
          }
          // The phase it works on as the command is taken: named, so that
          // a build that went on meanwhile stops no later than there.
          const phase = loop.current();
          // At no phase there is none to commit, and none that stays active:
          // the final acceptance, which only `now` cuts off, or the step
          // between two phases. Read before the stop, which may end it.
          const accepting = loop.accepting();
          if (now) {
            loop.stop("now");
            ctx.ui.notify(
              phase
                ? `The build stops at its next checkpoint. ${phase} stays active, and /obj start resumes it.`
                : accepting
                  ? "The build stops now, in the middle of final acceptance: no verdict is recorded, and /obj start goes on after the checks that had finished."
                  : "The build stops now, between two phases. /obj start goes on with the next one.",
              "info",
            );
            withdraw();
            return;
          }
          try {
            loop.stop("after", phase);
          } catch (error) {
            ctx.ui.notify(errorMessage(error), "warning");
            return;
          }
          withdraw();
          ctx.ui.notify(
            phase
              ? [
                  `The build stops once ${phase} is committed.`,
                  `/obj stop now stops it at the next checkpoint instead: ${phase} then stays active, and /obj start resumes it.`,
                ].join("\n")
              : accepting
                ? [
                    "The build stops once final acceptance has run to its end: what it finds is recorded, and a fix phase it adds waits for /obj start.",
                    "/obj stop now ends it at once instead: no verdict is recorded then, and /obj start goes on after the checks that had finished.",
                  ].join("\n")
                : "The build stops before its next phase begins. /obj start goes on with that one.",
            "info",
          );
        },
      },
      status,
      spike: {
        usage: "stop <S<n>>",
        description:
          "stop a spike this session runs (abandoned, or ended with what an earlier turn found), or end one that waits for your judgement without one: its code is saved and its scratch worktree removed",
        run: async (rest, ctx) => {
          const [action, id, ...extra] = rest;
          if (action !== "stop" || id === undefined || extra.length)
            throw new UsageError("takes stop and a spike's id, as in stop S1");
          await onLoaded(ctx, "/obj spike stop", (repo, key) =>
            stopSpike(ctx, repo, key, id.toUpperCase()),
          );
        },
        complete: (done, word) =>
          (done.length === 0
            ? ["stop"]
            : done.length === 1 && done[0] === "stop"
              ? [
                  ...[...spikes.active.values()]
                    .filter((s) => s.key === loadedKey() && !s.ending())
                    .map((s) => s.spike.id),
                  ...waitingSpikes(),
                ]
              : []
          )
            .filter((candidate) => candidate.startsWith(word))
            .map((candidate) => ({ value: candidate, label: candidate })),
      },
      archive: {
        usage: "[slug] | --undo [slug]",
        description:
          "archive this objective or the one named (landed: remove its worktree and branch; else set it aside), --undo restores one",
        run: async (rest, ctx) => {
          const repo = await getRepo(ctx);
          if (rest[0] === "--undo") {
            if (rest.length > 2)
              throw new UsageError("--undo takes at most a slug");
            await undoArchive(ctx, repo, rest[1]);
            return;
          }
          if (rest.length > 1) throw new UsageError("takes at most a slug");
          // Its worktree is where this session is.
          if (hosted() !== undefined) {
            ctx.ui.notify(HOSTED_REFUSAL, "warning");
            return;
          }
          if (rest[0] !== undefined) {
            const objective = named(ctx, repo, rest[0]);
            if (objective) await archive(ctx, repo, objective.key);
            return;
          }
          await onLoaded(ctx, "/obj archive", (at, key) =>
            archive(ctx, at, key),
          );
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
  return Object.assign(command, {
    standing,
    create,
    inspect,
    endSpike,
    archive: async (
      ctx: ExtensionContext,
      repo: Repository,
      key: string,
      signal?: AbortSignal,
    ) => {
      const from = whenGiven();
      const inspection = await inspect(repo, key, ctx.cwd);
      signal?.throwIfAborted();
      return carryOut(ctx, repo, inspection, from, async () => {}, signal);
    },
    restore,
    addWorktree,
    close: closeSession,
  });
}

/**
 * `/orca`: what Orca keeps per repository. `init` sets up worktree
 * provisioning and the repository's checks, and `config` chooses the default
 * worktree, how many checks run at once and the per-stage harness, model and thinking defaults. What is
 * wrong and how it is fixed is `/health`'s, everything about one objective
 * `/obj`'s.
 */
export function createOrcaCommand(
  deps: Pick<OrcaCommandDeps, "pi" | "getRepo" | "doctor" | "rowChoices">,
): DefinedCommand<ObjContext> {
  const { pi, getRepo, doctor, rowChoices } = deps;
  return defineCommand<ObjContext>({
    name: "orca",
    description: "Set up and configure Orca for this repository: /orca <verb>",
    help: (text, ctx, error) => {
      ctx.ui.notify(text, error === undefined ? "info" : "error");
    },
    verbs: {
      init: noArgs({
        usage: "",
        description:
          "set up this repository for Orca: check the layout, then work out what the setup lacks",
        run: (_rest, ctx) => doctor(ctx, { verb: "init" }),
      }),
      config: {
        usage: `[${CONFIG_USAGE}]`,
        description:
          "choose the default worktree, how many checks run at once and per-stage harness, model and thinking defaults (bare: open the menu)",
        run: async (rest, ctx) => {
          const repo = await getRepo(ctx);
          if (rest.length === 0) {
            if (
              withoutTerminal(
                ctx,
                `The settings menu is in the main session's terminal; here, type /orca config ${CONFIG_USAGE}.`,
              )
            )
              return;
            const snapshot = await refreshWorktrees(pi, ctx.cwd);
            // The menu shows the table itself, so nothing is printed after it.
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
            const [target, ...words] = rest;
            if (!isConfigTarget(target))
              throw new UsageError(
                `unknown stage "${target}"; expected one of ${configTargets.join(", ")}`,
              );
            // A registered harness's name first, when the row's harness
            // changes; the model and thinking level are then that harness's.
            const harness = isHarness(words[0]) ? words[0] : undefined;
            const [typed, thinking, ...extra] =
              harness === undefined ? words : words.slice(1);
            if (harness === undefined && typed === undefined)
              throw new UsageError(
                `needs a harness (${harnesses.join(", ")}), a model, or both`,
              );
            if (extra.length) throw new UsageError("takes at most four words");
            const resets = saveConfig(ctx, repo, {
              rows: target,
              ...(harness === undefined ? {} : { harness }),
              ...(typed === undefined ? {} : { model: typed }),
              ...(thinking === undefined ? {} : { thinking }),
            });
            ctx.ui.notify(
              [
                renderModels(resolveModels(ctx, repo)),
                ...(resets.length
                  ? [
                      `Reset to their defaults, not offered by the row's harness: ${resets.join(", ")}`,
                    ]
                  : []),
              ].join("\n"),
              "info",
            );
          }
        },
        complete: async (done, word) => {
          const [target, ...words] = done;
          const harness = isHarness(words[0]) ? words[0] : undefined;
          const position = words.length - (harness === undefined ? 0 : 1);
          // What every row of the target accepts, each on the harness named
          // here or else the one it is stored on.
          const offered =
            target !== undefined && isConfigTarget(target) && position < 2
              ? await rowChoices(
                  configRows(target).map((row) => row.name),
                  harness,
                )
              : { models: [], thinking: [] };
          const candidates: readonly string[] =
            done.length === 0
              ? configTargets
              : position === 0
                ? [
                    ...(harness === undefined ? harnesses : []),
                    ...offered.models,
                  ]
                : position === 1
                  ? offered.thinking
                  : [];
          return candidates
            .filter((candidate) => candidate.startsWith(word))
            .map((candidate) => ({ value: candidate, label: candidate }));
        },
      },
    },
  });
}

/** The view `/obj` opens: the `o` mode's name. */
const OBJ_VIEW = "obj";

/** The view `/health` opens: the `h` mode's name. */
const HEALTH_VIEW = "health";

/**
 * `/health`: what is wrong with Orca's setup here, and every way to act on
 * it. Bare it opens the `h` view, whose keys give these very lines; without
 * a terminal it says the status instead. Nothing here starts by itself.
 */
export function createHealthCommand(
  deps: Pick<OrcaCommandDeps, "doctor" | "healthIds">,
): DefinedCommand<ObjContext> {
  const { doctor, healthIds } = deps;
  const ids = async (done: string[], word: string) =>
    (done.length === 0 ? [...new Set(await healthIds())] : [])
      .filter((id) => id.startsWith(word))
      .map((id) => ({ value: id, label: id }));
  const one = (rest: string[]): string => {
    const [id, ...extra] = rest;
    if (id === undefined || extra.length)
      throw new UsageError("takes the id of one item");
    return id;
  };
  const mark = (
    verb: (typeof DOCTOR_MARKS)[number],
    description: string,
  ): Verb<ObjContext> => ({
    usage: "<id>",
    description,
    run: (rest, ctx) => doctor(ctx, { verb, id: one(rest) }),
    complete: ids,
  });
  return defineCommand<ObjContext>({
    name: "health",
    description:
      "See what is wrong with Orca's setup here, and fix it: /health [<verb>]",
    help: (text, ctx, error) => {
      ctx.ui.notify(text, error === undefined ? "info" : "error");
    },
    bare: {
      description:
        "open the health view, as h does; without a terminal, say the status",
      run: async (ctx) => {
        if (ctx.mode !== "tui") return doctor(ctx, { verb: "list" });
        if (!openMode(HEALTH_VIEW))
          ctx.ui.notify(
            "The health view cannot open over what is on screen now. /health status says the same in the chat.",
            "warning",
          );
      },
    },
    verbs: {
      status: noArgs({
        usage: "",
        description: "say in the chat what is wrong, and what fixes each",
        run: (_rest, ctx) => doctor(ctx, { verb: "list" }),
      }),
      setup: noArgs({
        usage: "",
        description:
          "work out .orca/setup and .orca/checks.json anew, and ask before installing them; a script that is only out of date and still works is kept",
        run: (_rest, ctx) => doctor(ctx, { verb: "fix", id: "setup" }),
      }),
      fix: {
        usage: "<id>",
        description:
          "run the fix of one item; an id is from the status or the view, and a report's may be shortened",
        run: (rest, ctx) => doctor(ctx, { verb: "fix", id: one(rest) }),
        complete: ids,
      },
      done: mark("done", "mark an item as fixed"),
      dismiss: mark("dismiss", "hide an item"),
      reopen: mark("reopen", "take a done or a dismiss back"),
    },
  });
}
