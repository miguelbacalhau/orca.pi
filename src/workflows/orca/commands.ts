import * as fs from "node:fs";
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
import { openMenu, setSettings } from "../../core/menu/api.ts";
import { confirm } from "../../core/modal/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import { pick, withoutTerminal } from "../../core/picker/api.ts";
import {
  type Harness,
  harnesses,
  isHarness,
} from "../../core/subagents/api.ts";
import {
  modelChoices,
  type RowKeys,
  thinkingChoices,
} from "../../session/agents/api.ts";
import { discussing, runChange } from "../../session/discuss/api.ts";
import {
  announceWorktreeAdded,
  refreshWorktrees,
  setDefault,
  worktrees,
} from "../../session/worktrees/api.ts";
import { approveDocument } from "./approval.ts";
import {
  type ConfigRow,
  configDefinition,
  defaultBase,
  defaultKeys,
  renderModels,
  resolveModels,
  stageKeys,
  toolRows,
} from "./config.ts";
import { canonicalModel, stages } from "./contracts.ts";
import {
  askStopMode,
  type LoopExecutor,
  notRunning,
  parseLoop,
} from "./loop.ts";
import { objNotice } from "./notice.ts";
import { type Objective, spikeLine } from "./objective.ts";
import {
  type Archived,
  type ArchiveInspection,
  archivedObjectives,
  archiveObjectiveWorktree,
  archiveQuestion,
  inspectArchive,
  namedArchive,
  reattachWorktree,
  restoreArchived,
} from "./objective-archive.ts";
import { HOSTED_REFUSAL } from "./objective-child.ts";
import { draftIdea, draftSpec, saveSpecDraft } from "./objective-draft.ts";
import {
  type InterviewBrief,
  interviewBrief,
  interviewMessage,
} from "./objective-interview.ts";
import {
  type ObjectiveOwner,
  ObjectiveUnavailable,
  ownedElsewhere,
} from "./objective-owner.ts";
import { type PlanningOutcome, planningSummary } from "./objective-planning.ts";
import {
  createObjectiveWorktree,
  findObjective,
  objectiveChoices,
  objectiveDigest,
  parseNew,
} from "./objective-session.ts";
import type { SpikeRunner } from "./objective-spike.ts";
import { loadObjective, loadPlan, loadSpikes } from "./objective-store.ts";
import { liveDigest } from "./objective-view.ts";
import { loadedObjective } from "./selection.ts";
import type { StageRunner } from "./stage-runner.ts";
import type { Repository } from "./store.ts";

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
   * triggers `for-user` may start a build: only a command that asks for one
   * sends it so.
   */
  loadContext(
    ctx: ExtensionContext,
    repo: Repository,
    request: string,
    triggerTurn: boolean | "for-user",
    summary?: string,
  ): void | Promise<void>;
  /**
   * Provision a new objective's worktree in the background, where research
   * can wait for it.
   */
  provision(repo: Repository, objective: Objective): void;
  /** What runs the drafting agent for `ctx`'s session. */
  agent(ctx: ExtensionContext): StageRunner;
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
  /** The spikes this session runs: an archive stops the objective's first. */
  spikes: Pick<SpikeRunner, "active" | "stop">;
  /** The one objective this session is for, when a hub hosts it. */
  hosted(): string | undefined;
  /** The loaded objective's key, for completion, which has no context. */
  loadedKey: () => string | undefined;
  /** Diagnose worktree provisioning and offer the doctor's deep pass. */
  doctor(ctx: ExtensionCommandContext, mode: "init" | "doctor"): Promise<void>;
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

export const NO_OBJECTIVE =
  "No objective loaded. Load one with /obj open, or start one with /obj new <idea>.";

export function requireUI(ctx: ExtensionContext): void {
  if (!ctx.hasUI)
    throw new Error("Orca approval requires an extension-owned interactive UI");
}

/** The first word of `/orca config <target> …`: one stage or tool row, every one of them, or the default rows. */
const configTargets = [...stages, ...toolRows, "all", "default"] as const;
const CONFIG_USAGE = "<stage>|all|default [<harness>] [<model> [<thinking>]]";
type ConfigTarget = (typeof configTargets)[number];
function isConfigTarget(word: string): word is ConfigTarget {
  return (configTargets as readonly string[]).includes(word);
}
/** The rows `/orca config <target>` writes: `all` is every row but the default. */
function configRows(target: ConfigTarget): Array<{
  name: ConfigRow;
  keys: RowKeys;
}> {
  if (target === "default") return [{ name: "default", keys: defaultKeys }];
  const names = target === "all" ? [...stages, ...toolRows] : [target];
  return names.map((name) => ({ name, keys: stageKeys(name) }));
}

export function createObjCommand(
  deps: Omit<OrcaCommandDeps, "doctor" | "rowChoices">,
): DefinedCommand<ExtensionCommandContext> {
  const {
    pi,
    getRepo,
    owner,
    load,
    loadContext,
    provision,
    agent,
    plan,
    loops,
    spikes,
    hosted,
    loadedKey,
  } = deps;

  /**
   * Runs `act`, a command that changes the loaded objective, as its owner.
   * Says why not when none is loaded or another session owns it. A command that
   * waits for the model waits before this: what is loaded is decided, and
   * claimed, only once it acts.
   */
  const onLoaded = async (
    ctx: ExtensionCommandContext,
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
   * `/obj archive` on the loaded objective: refused while an executor runs
   * it here or holds its lock; asks, naming what goes and what is kept;
   * then archives it and clears the session pointer.
   */
  const archiveLoaded = async (
    ctx: ExtensionCommandContext,
    repo: Repository,
    key: string,
  ): Promise<void> => {
    if (loops.active.has(key)) {
      ctx.ui.notify(
        "A loop of this objective is running here; stop it first (/obj stop).",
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
    if (
      !(await confirm(ctx, question.title, question.body, { objective: key }))
    )
      return;
    await ctx.waitForIdle();
    let archived: Archived;
    try {
      await spikes.stop(key, "The objective was archived");
      archived = await archiveObjectiveWorktree(pi, repo, inspection);
    } catch (error) {
      ctx.ui.notify(
        `Orca could not archive it: ${errorMessage(error)}`,
        "error",
      );
      return;
    }
    if (loadedObjective(repo) === key) load(repo, null);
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
      const { key } = objective;
      await owner.during(repo, key, "/obj archive", () =>
        restoreArchived(pi, repo, key),
      );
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

  /** Creates objective `idea` and loads it into this session. */
  const create = async (
    ctx: ExtensionCommandContext,
    repo: Repository,
    idea: string,
    base: string | undefined,
  ): Promise<void> => {
    if (hosted() !== undefined) {
      ctx.ui.notify(HOSTED_REFUSAL, "warning");
      return;
    }
    let objective: Objective;
    try {
      objective = await createObjectiveWorktree(pi, repo, {
        idea,
        base: base ?? defaultBase(worktrees.get()),
        cwd: ctx.cwd,
      });
    } catch (error) {
      ctx.ui.notify(
        `Orca could not create the objective: ${errorMessage(error)}`,
        "error",
      );
      return;
    }
    load(repo, objective.key);
    provision(repo, objective);
    announceWorktreeAdded(pi, {
      name: `orca-${objective.slug}`,
      branch: objective.branch,
    });
    await refreshWorktrees(pi, ctx.cwd).catch(() => undefined);
    // Research is refused while discussing, so no turn is started for it.
    const held = discussing.get() !== undefined;
    await loadContext(
      ctx,
      repo,
      held
        ? "New objective, created from this discussion. Once discuss mode ends: call obj_research with its key, then go on discussing it in this conversation."
        : "New objective: call obj_research with its key, then discuss it in this conversation.",
      !held,
      `Objective created · ${objective.branch}`,
    );
  };
  /**
   * `/obj draft`: what the conversation arrived at, as edits to the loaded
   * objective's spec or as a new objective's idea. The user sees the draft
   * and confirms it; nothing is written before.
   */
  const writeUp = async (
    ctx: ExtensionCommandContext,
    repo: Repository,
  ): Promise<void> => {
    requireUI(ctx);
    await ctx.waitForIdle();
    const drafting = { exec: pi, ctx, agent: agent(ctx) };
    const confirmed = (
      title: string,
      document: string,
      accept: string,
      details?: string,
      objective?: string,
    ) =>
      approveDocument(pi, ctx, title, document, {
        ...(details === undefined ? {} : { details }),
        source: "objective",
        objective,
        recordDecline: true,
        labels: { accept, decline: "Discard", details: "Full spec" },
      });
    if (loadedObjective(repo) === undefined) {
      ctx.ui.notify("Drafting an objective…", "info");
      const idea = await draftIdea(drafting);
      if (idea === undefined)
        ctx.ui.notify("The conversation settled on nothing to build.", "info");
      else if (await confirmed("New objective", idea, "Create objective"))
        await create(ctx, repo, idea, undefined);
      return;
    }
    await onLoaded(ctx, "/obj draft", async (repo, key) => {
      ctx.ui.notify("Drafting spec edits…", "info");
      const drafted = await draftSpec(drafting, repo, key);
      if (drafted === undefined) {
        ctx.ui.notify(
          "The conversation settled no change to the spec.",
          "info",
        );
        return;
      }
      const { title } = drafted.prior;
      if (
        !(await confirmed(
          `Spec edits for ${title}`,
          drafted.summary,
          "Save edits",
          `${drafted.summary}\n\n${drafted.spec}`,
          key,
        ))
      )
        return;
      saveSpecDraft(repo, key, drafted);
      objNotice(pi, `Spec updated · ${title}`, "success");
      await loadContext(
        ctx,
        repo,
        "The user ran /obj draft and saved spec edits drafted from this conversation.",
        false,
        "Spec updated",
      );
    });
  };

  const open: Verb<ExtensionCommandContext> = {
    usage: "[slug]",
    description:
      "pick an objective (or name its slug) and load it into this session",
    // Loading writes nothing; a missing worktree is added back only outside
    // discuss mode.
    changes: false,
    run: async (rest, ctx) => {
      if (rest.length > 1) throw new UsageError("takes at most a slug");
      const repo = await getRepo(ctx);
      let key = rest[0] ?? hosted();
      if (key === undefined) {
        const choices = await objectiveChoices(pi, repo, loadedObjective(repo));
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
        const picked = await pick(ctx, {
          title: "Orca objectives",
          options: choices,
        });
        if (!picked) return;
        key = picked.value;
      } else {
        let found: Objective | undefined;
        try {
          found = findObjective(repo, key);
        } catch (error) {
          ctx.ui.notify(errorMessage(error), "error");
          return;
        }
        if (!found) {
          ctx.ui.notify(
            `No objective named ${key}. Open /obj open to pick one.`,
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
      if (hosted() !== undefined && key !== hosted()) {
        ctx.ui.notify(HOSTED_REFUSAL, "warning");
        return;
      }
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
      const objective = loadObjective(repo, key);
      // Restored by `/obj archive --undo` (or removed by hand): the
      // worktree comes back on its branch, provisioned as when created.
      try {
        const refusal = await runChange("/obj open", async () => {
          if (readOnly !== undefined) return;
          const added = await owner.during(
            repo,
            objective.key,
            "/obj open",
            () => reattachWorktree(pi, repo, objective),
          );
          if (!added) return;
          provision(repo, objective);
          announceWorktreeAdded(pi, {
            name: path.basename(objective.worktree),
            branch: objective.branch,
          });
          await refreshWorktrees(pi, ctx.cwd).catch(() => undefined);
        });
        if (refusal !== undefined && !fs.existsSync(objective.worktree))
          ctx.ui.notify(
            "Its worktree is missing and discuss mode adds none: open it again after /discuss off.",
            "warning",
          );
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
      if (readOnly !== undefined) ctx.ui.notify(readOnly, "warning");
    },
  };
  /**
   * `/obj spike stop <S<n>>`: ends one spike this session runs, through the
   * runner's own stop, so it is recorded as abandoned and its worktree goes
   * as any ended spike's does. The conversation, which waits for its
   * findings, learns there are none.
   */
  const stopSpike = async (
    ctx: ExtensionCommandContext,
    repo: Repository,
    key: string,
    id: string,
  ): Promise<void> => {
    const running = spikes.active.get(`${key}/${id}`);
    if (!running) {
      const spike = loadSpikes(repo, key).find((s) => s.id === id);
      ctx.ui.notify(
        spike === undefined
          ? `The loaded objective has no spike ${id}.`
          : spike.state === "running"
            ? `Spike ${id} is not running in this session: the one that runs it can stop it, and if that session is gone the next spike or an archive settles it.`
            : `Spike ${id} has ended already (${spikeLine(spike)}).`,
        "info",
      );
      return;
    }
    if (running.ending()) {
      ctx.ui.notify(`Spike ${id} is ending already.`, "info");
      return;
    }
    running.stop("Stopped by the user");
    ctx.ui.notify(`Spike ${id} stopping`, "info");
    // The runner tells the user of an end that could not be recorded; the
    // conversation still has to know that no findings come.
    const recorded = await running.done.then(
      () => true,
      () => false,
    );
    if (loadedObjective(repo) !== key) return;
    await loadContext(
      ctx,
      repo,
      `The user stopped spike ${id} before it had an answer: its question is still open.${recorded ? "" : " Its end could not be fully recorded; the next spike or an archive settles it."} Do not start it again unless they ask.`,
      false,
      `Spike ${id} stopped`,
    );
  };
  const status = noArgs<ExtensionCommandContext>({
    usage: "",
    description:
      "report the loaded objective's state, phases and open decisions",
    changes: false,
    run: async (_rest, ctx) => {
      const repo = await getRepo(ctx);
      const key = loadedObjective(repo);
      if (key) {
        // What the disk cannot say: a stop asked of, or a ruling
        // awaited by, an executor this session runs.
        const loop = loops.active.get(key);
        const digest = await liveDigest(pi, repo, key, {
          stopping: loop?.stopping() !== undefined,
          waiting: loop?.waiting() ?? false,
        });
        const readOnly = ownedElsewhere(repo, key);
        ctx.ui.notify(
          readOnly === undefined ? digest : `${digest}\n${readOnly}`,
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
    guard: runChange,
    bare: {
      description:
        "the loaded objective's status; with none loaded, pick one to open",
      run: async (ctx) => {
        const repo = await getRepo(ctx);
        if (loadedObjective(repo)) await status.run([], ctx, "");
        else await open.run([], ctx, "");
      },
    },
    verbs: {
      new: {
        usage: "[--base <ref>] <idea>",
        description:
          "create an objective: branch feature/<slug>, worktree orca-<slug>, research and discussion",
        changes: true,
        run: async (_rest, ctx, raw) => {
          let parsed: ReturnType<typeof parseNew>;
          try {
            parsed = parseNew(raw);
          } catch (error) {
            throw new UsageError(errorMessage(error));
          }
          if (parsed.idea === "") throw new UsageError("needs an idea");
          const repo = await getRepo(ctx);
          await create(ctx, repo, parsed.idea, parsed.base);
        },
      },
      draft: noArgs({
        usage: "",
        description:
          "write up this conversation for your approval: edits to the loaded objective's spec, or with none loaded a new objective",
        // The way out of discuss mode with an idea: it writes only what the
        // user has seen and confirmed.
        changes: false,
        run: async (_rest, ctx) => {
          const repo = await getRepo(ctx);
          try {
            await writeUp(ctx, repo);
          } catch (error) {
            ctx.ui.notify(
              `Orca could not draft it: ${errorMessage(error)}`,
              "error",
            );
          }
        },
      }),
      open,
      interview: {
        usage: "[section]",
        description:
          "stress-test the loaded objective's spec section by section (or one: outcome, requirements, non-goals, constraints, design, decisions, G<n>), writing each answer as it is given",
        changes: true,
        run: async (rest, ctx) => {
          if (rest.length > 1) throw new UsageError("takes at most a section");
          // Whatever is still running or queued settles first: the interview
          // starts from the spec, and the phases, as they are then.
          await ctx.waitForIdle();
          await onLoaded(ctx, "/obj interview", async (repo, key) => {
            let brief: InterviewBrief;
            try {
              brief = interviewBrief(repo, key, rest[0]);
            } catch (error) {
              ctx.ui.notify(
                `Orca cannot interview it: ${errorMessage(error)}`,
                "warning",
              );
              return;
            }
            // The interview is the session's own turn: its instructions and
            // the spec as it stands, with the conversation it already has.
            pi.sendMessage(
              {
                customType: "orca:context",
                content: interviewMessage(brief),
                display: true,
                details: {
                  summary: `Interview · ${brief.section === "all" ? "the whole spec" : brief.section}`,
                  request: `/obj interview${rest[0] ? ` ${rest[0]}` : ""}`,
                },
              },
              { triggerTurn: true, deliverAs: "followUp" },
            );
          });
        },
      },
      plan: noArgs({
        usage: "",
        description:
          "plan the loaded objective: phases, plan review and one revision, then your approval",
        changes: true,
        run: async (_rest, ctx) => {
          await ctx.waitForIdle();
          await onLoaded(ctx, "/obj plan", async (repo, key) => {
            requireUI(ctx);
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
            if (outcome.status !== "installed")
              ctx.ui.notify(summary, "warning");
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
          });
        },
      }),
      loop: {
        usage: "[--until P<n>] [instructions]",
        description:
          "build the loaded objective's pending phases in order, one commit each; instructions first add one ad-hoc phase",
        changes: true,
        run: async (rest, ctx) => {
          let parsed: ReturnType<typeof parseLoop>;
          try {
            parsed = parseLoop(rest);
          } catch (error) {
            throw new UsageError(errorMessage(error));
          }
          const { until, instructions } = parsed;
          // Instructions are the model's to act on, queued behind its turn.
          if (!instructions) await ctx.waitForIdle();
          await onLoaded(ctx, "/obj loop", async (repo, key) => {
            requireUI(ctx);
            if (instructions) {
              // The session writes the ad-hoc phase, then starts the loop.
              await loadContext(
                ctx,
                repo,
                `The user ran /obj loop${until ? ` --until ${until}` : ""} with instructions: ${JSON.stringify(instructions)}. Write one ad-hoc phase from them (title, goal, 1–3 acceptance commands) and call obj_loop with it${until ? ` and until ${until}` : ""}.`,
                "for-user",
                "Loop · writing the ad-hoc phase",
              );
              return;
            }
            try {
              const loop = await loops.start(ctx, repo, key, {
                resume: true,
                ...(until ? { until } : {}),
              });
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
          });
        },
      },
      stop: noArgs({
        usage: "",
        description:
          "stop the loaded objective's loop: now, or after the work in flight",
        // Stopping a running build is always possible.
        changes: false,
        run: async (_rest, ctx) => {
          const repo = await getRepo(ctx);
          const key = loadedObjective(repo);
          if (!key) {
            ctx.ui.notify(NO_OBJECTIVE, "info");
            return;
          }
          const loop = loops.active.get(key);
          if (!loop) {
            const plan = loadPlan(repo, key);
            // A loop belongs to its owner, who alone can stop it.
            ctx.ui.notify(
              ownedElsewhere(repo, key) ?? notRunning(plan),
              "info",
            );
            return;
          }
          requireUI(ctx);
          let stop: Awaited<ReturnType<typeof askStopMode>>;
          try {
            stop = await askStopMode(ctx, loop);
          } catch (error) {
            ctx.ui.notify(errorMessage(error), "warning");
            return;
          }
          if (loops.active.get(key) !== loop) {
            ctx.ui.notify("The loop has ended already.", "info");
            return;
          }
          if (!stop) return;
          loop.stop(stop.mode, stop.after);
          ctx.ui.notify(
            stop.mode === "now"
              ? "Loop stopping at its next checkpoint"
              : `Loop stops after ${stop.after ?? "the current phase"}`,
            "info",
          );
        },
      }),
      spike: {
        usage: "stop <S<n>>",
        description:
          "stop a spike this session runs: it is recorded as abandoned and its scratch worktree removed",
        changes: true,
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
              ? [...spikes.active.values()]
                  .filter((s) => s.key === loadedKey() && !s.ending())
                  .map((s) => s.spike.id)
              : []
          )
            .filter((candidate) => candidate.startsWith(word))
            .map((candidate) => ({ value: candidate, label: candidate })),
      },
      status,
      archive: {
        usage: "[--undo [slug]]",
        description:
          "archive the loaded objective (landed: remove its worktree and branch; else set it aside), --undo restores one",
        changes: true,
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
          // Its worktree is where this session is.
          if (hosted() !== undefined) {
            ctx.ui.notify(HOSTED_REFUSAL, "warning");
            return;
          }
          await onLoaded(ctx, "/obj archive", (at, key) =>
            archiveLoaded(ctx, at, key),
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
  return command;
}

/**
 * `/orca`: what Orca keeps per repository. `init` and `doctor` set up and
 * diagnose worktree provisioning and the repository's checks (`doctor` also
 * takes over locks an older build left), and `config` chooses the default
 * worktree and the per-stage harness, model and thinking defaults. Everything about
 * one objective is `/obj`'s.
 */
export function createOrcaCommand(
  deps: Pick<OrcaCommandDeps, "pi" | "getRepo" | "doctor" | "rowChoices">,
): DefinedCommand<ExtensionCommandContext> {
  const { pi, getRepo, doctor, rowChoices } = deps;
  return defineCommand<ExtensionCommandContext>({
    name: "orca",
    description:
      "Set up, check and configure Orca for this repository: /orca <verb>",
    help: (text, ctx, error) => {
      ctx.ui.notify(text, error === undefined ? "info" : "error");
    },
    guard: runChange,
    verbs: {
      init: noArgs({
        usage: "",
        description:
          "set up this repository for Orca: check the layout and derive worktree provisioning",
        changes: true,
        run: (_rest, ctx) => doctor(ctx, "init"),
      }),
      doctor: noArgs({
        usage: "",
        description:
          "diagnose worktree provisioning and checks, offer to re-derive .orca/setup and .orca/checks.json",
        changes: true,
        run: async (_rest, ctx) => {
          await doctor(ctx, "doctor");
        },
      }),
      config: {
        usage: `[${CONFIG_USAGE}]`,
        description:
          "choose the default worktree and per-stage harness, model and thinking defaults (bare: open the menu)",
        changes: true,
        run: async (rest, ctx) => {
          const repo = await getRepo(ctx);
          const def = configDefinition(ctx, repo);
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
            const current = resolveModels(ctx, repo);
            // Every row of the target is checked, each against what its own
            // harness offers, before any of them is written.
            const changes: Array<[string, string]> = [];
            const refusals: string[] = [];
            for (const { name, keys } of configRows(target)) {
              const inherits = name !== "default";
              const on = harness ?? current.harnesses[name];
              if (harness !== undefined) changes.push([keys.harness, harness]);
              if (typed !== undefined) {
                const offered = modelChoices(ctx, on, inherits);
                const model = on === "pi" ? canonicalModel(typed) : typed;
                if (offered.options.includes(model))
                  changes.push([keys.model, model]);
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
              throw new UsageError(
                `${refusals.join("\n")}\nNothing was saved.`,
              );
            // One write. A row whose stored model or thinking level its
            // new harness does not offer is reset in it.
            const resets = setSettings(ctx.cwd, def, changes);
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
