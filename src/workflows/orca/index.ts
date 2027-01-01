import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import {
  handOn,
  type Mark,
  posted,
  showQuestion,
  withdraw,
} from "../../core/answers/api.ts";
import type { DefinedCommand } from "../../core/command/api.ts";
import {
  ExecutionScope,
  onQuit,
  ownedExec,
  probeOwnership,
  QUIT_SESSION_MS,
  quitAtShutdown,
  quitOver,
  quitting,
  quitWait,
  servesClient,
} from "../../core/execution/api.ts";
import { setStatusColor } from "../../core/footer/api.ts";
import {
  currentRoom,
  presentInHub,
  registerSlashAlias,
  runCommand,
  tell,
  viewerChanged,
} from "../../core/modal/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import { surviveClosedOutput } from "../../core/rpc/api.ts";
import { followCalls, followEntries } from "../../core/shell/api.ts";
import { HeldResults, type Result } from "../../session/agents/api.ts";
import {
  draftAsked,
  onDraft,
  registerPullRequestContext,
  restoreDraft,
} from "../../session/github/api.ts";
import {
  fromUser,
  type Ran,
  userAsked,
  userBehind,
  userMark,
  userMessage,
  userOrder,
  userSaw,
} from "../../session/origin/api.ts";
import { runsOn, spawnedWork } from "../../session/spawn/api.ts";
import {
  registerRemovalClaim,
  worktrees,
  worktreeTool,
} from "../../session/worktrees/api.ts";
import { type DocumentData, ORCA_DOCUMENT, postDocument } from "./approval.ts";
import {
  asObjContext,
  createHealthCommand,
  createObjCommand,
  createOrcaCommand,
  type GoOnRequest,
  type ObjContext,
  requireUI,
} from "./commands.ts";
import { defaultBase, resolveModels, rowChoices } from "./config.ts";
import { configTool } from "./config-tool.ts";
import { canonicalModel } from "./contracts.ts";
import { Decisions } from "./decisions.ts";
import {
  answerDoctor,
  askDoctorAgain,
  DOCTOR_ANSWERS,
  type DoctorCommandDeps,
  type DoctorRequest,
  readinessSummary,
  runDoctor,
} from "./doctor.ts";
import { DOCTOR_MARKS, isDoctorMark } from "./doctor-fix.ts";
import { readDoctorQuestion } from "./doctor-question.ts";
import { limitSays, movedSays, quotedWords, upTo } from "./documents.ts";
import { refreshHealth, registerHealth } from "./health.ts";
import { registerHub, tellStaleHost } from "./hub.ts";
import {
  type ActiveLoop,
  ALREADY_RUNNING,
  type BuildRequest,
  firstLimit,
  LoopExecutor,
  type LoopStartOptions,
  NeedsPlan,
  notRunning,
  untilRefusal,
  WANTED,
} from "./loop.ts";
import { namedChoice, namedParameters, names } from "./named-choice.ts";
import { type ContextDetails, objectiveLines, objNotice } from "./notice.ts";
import {
  adHocSchema,
  inForce,
  keptPhases,
  type Objective,
  objectiveKeySchema,
  phaseId,
  type Spike,
  saveFailure,
  spikeId,
  spikeLine,
  spikeMark,
  spikeOwed,
  spikeSummary,
  spikeUnsettled,
  spikeWaits,
} from "./objective.ts";
import {
  announce,
  announceAsked,
  announceBeside,
  askArchive,
  BEGIN_FLAG,
  type Beside,
  beginsObjective,
  type Halt,
  type Halted,
  HOSTED_REFUSAL,
  type HubRequest,
  hostedObjective,
  OBJECTIVE_FLAG,
  receiveHubMessages,
} from "./objective-child.ts";
import { objectiveHost } from "./objective-host.ts";
import { interviewBrief, interviewMessage } from "./objective-interview.ts";
import { InvestigationRunner } from "./objective-investigations.ts";
import { hostingRefused, liesIn } from "./objective-launch.ts";
import {
  ANSWER,
  assertHeld,
  ObjectiveOwner,
  ObjectiveUnavailable,
  ownedElsewhere,
  ownerLine,
  runningBuild,
  sessionLock,
} from "./objective-owner.ts";
import { type PassEnded, PlanningRunner } from "./objective-passes.ts";
import {
  cutOffAhead,
  editsSay,
  installApproved,
  NoPlan,
  type PlanningOutcome,
  planFirst,
  planningSummary,
  planObjective,
  planReviewed,
  presentedPlan,
  StillWaits,
  waitingPlan,
  wantChanged,
} from "./objective-planning.ts";
import {
  asQuestion,
  type ChatQuestion,
  ChatQuestions,
} from "./objective-questions.ts";
import {
  researched,
  researchObjective,
  type SnapshotAgent,
} from "./objective-research.ts";
import {
  findObjective,
  holdCheckout,
  objectiveAtPath,
  objectiveDigest,
  provisionObjective,
  setupCutOff,
  setupFailedBefore,
} from "./objective-session.ts";
import {
  MAX_MINUTES,
  SpikeRunner,
  spikeLeft,
  sweepSpikes,
} from "./objective-spike.ts";
import {
  approveAhead,
  approvedAhead,
  assertHolds,
  type BuildOrder,
  journal,
  journalPosition,
  keepForPlan,
  limitBuild,
  limitsOf,
  loadInvestigations,
  loadObjective,
  loadPlan,
  loadRecords,
  loadResearch,
  loadSpikes,
  objectiveKeys,
  orderVoided,
  provisioningOutcome,
  tookBack,
  withRecords,
} from "./objective-store.ts";
import {
  assignedIds,
  decide,
  decideParameters,
  decisionRow,
  listRevisions,
  objectiveChanges,
  objectiveParameters,
  readSection,
  writeObjective,
} from "./objective-tools.ts";
import {
  hostedSession,
  refreshObjectives,
  resetObjectives,
  tellInvestigating,
} from "./objective-view.ts";
import {
  readUnread,
  retire,
  saidProblems,
  type VisitDeps,
  Visits,
} from "./objective-visits.ts";
import { endRequest } from "./outcome.ts";
import { PhaseRows } from "./phase-rows.ts";
import { objectivePresents } from "./presents.ts";
import { orcaPullRequestContext } from "./pull-request.ts";
import { advice, refusal, refusals } from "./refusals.ts";
import {
  healthToolLabel,
  healthToolPresentation,
  type ObjectiveTool,
  objectivePresentation,
  registerHubRows,
  registerRenderers,
  TOOL_LABELS,
  type ToolDetails,
  toolResult,
  WRITES,
} from "./renderers.ts";
import {
  clearSelection,
  loadedObjective,
  requireObjective,
  selection,
  selectObjective,
} from "./selection.ts";
import { stageRunner } from "./stage-runner.ts";
import {
  indicatorColor,
  investigatingIndicator,
  PLANNING_INDICATOR,
  QUESTION_INDICATOR,
  RESEARCHING_INDICATOR,
  spikesIndicator,
} from "./status.ts";
import {
  NoLayout,
  NotBareLayout,
  type Repository,
  repository,
} from "./store.ts";

/** What a plan in the chat ends with. */
const PLAN_ASKS = "Build it, or tell me what to change.";
/** What the model is told of an approval in advance that nothing used up. */
const STANDS =
  "the user's approval in advance still stands, and builds the next plan as soon as it is ready";
const TAKEN_BACK: Halted = {
  stopped: true,
  what: "the approval in advance, which is taken back: the next plan waits in the chat for their approval",
  row: "Approval in advance taken back · the plan will wait for you",
};
/** A plan that was posted and is not built, although the user approved it in advance. */
class NotBuilt extends Error {
  constructor(proposal: number, words: string, why: string) {
    super(
      `Plan ${proposal} is ready, but it is not being built as you had said (${quotedWords(words)}): ${why}`,
    );
  }
}

/** The plan that was approved is out of date: nothing came of that, and only a new one goes on. */
class Outdated extends Error {
  /** In a clause. */
  readonly why: string;
  /** `checks` is what of the repository's checks is another, where the plan does not fit those alone. */
  constructor(checks?: string) {
    super(
      checks === undefined
        ? "Nothing was installed or built: the objective, its decisions, a spike they rest on, its branch, the installed plan or the repository's checks changed since that plan was made. A new one is needed, once no spike waits to be judged"
        : `Nothing was installed or built: that plan does not fit the repository's checks any more, which changed since it was made (${checks}). A new one is needed`,
    );
    this.why =
      checks === undefined
        ? "what the plan was made for changed since"
        : `the plan does not fit the repository's checks any more (${checks})`;
  }
}

/** The session's own model, `provider/id`, as a spawn from it inherits it. */
const sessionModel = (ctx: ExtensionContext) =>
  ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;

/** The message that has the conversation decide for a build. */
const DECISION = "orca:decision";

/** What came of something of an objective's that ran beside the conversation. */
interface OrcaResult extends Result {
  key: string;
  /** It is a question of a build that runs, and no result of anything. */
  asks?: true;
}

/**
 * Registers the `/orca` and `/obj` commands and the conversation tools; execution stays
 * in the loop executor. Which objective the conversation targets
 * is an in-memory selection cleared in every `session_start`; everything
 * else is durable under `.orca/pi/`.
 */
export default function orcaExtension(
  pi: ExtensionAPI,
  deps: {
    agent?: import("./stage-runner.ts").StageRunner;
    /** For tests, how the objectives' sessions are launched. */
    sessions?: VisitDeps["launch"];
    /** For tests, the home that health keeps its records about Orca under. */
    home?: string;
  } = {},
): void {
  let ended = false;
  /** A build's decisions go to the conversation in turns of their own, like results. */
  const decisions = new Decisions(({ id, objective, message, lost }) => {
    const ctx = currentCtx;
    if (ended || !ctx) return lost("there is no conversation");
    results.add({
      ctx,
      key: objective,
      asks: true,
      message: async () => {
        const content = message();
        if (content === undefined) return undefined;
        if (loadedKey() !== objective)
          return void lost("the conversation is about another objective");
        if (!ctx.model) return void lost("the conversation has no model");
        return {
          customType: DECISION,
          content,
          display: false,
          details: { id },
        };
      },
      failed: (error) => lost(errorMessage(error)),
    });
  });
  pi.on("message_start", ({ message }) => {
    if (message.role === "custom" && message.customType === DECISION)
      decisions.begun((message.details as { id: string }).id);
  });
  const loops = new LoopExecutor(pi, {
    decisions,
    live: (repo, key) => !ended && loadedObjective(repo) === key,
    prepared: async (key) => {
      await provisioning.get(key);
      assertLive();
    },
    ...(deps.agent ? { agent: deps.agent } : {}),
    onStarting: () => {
      const key = loadedKey();
      // From here on a plan that waits is asked about once the build is over.
      if (key && loops.active.has(key)) questions.withdraw(key);
      if (currentCtx) sayBesideSoon(currentCtx);
    },
    // The ended loop's state rides along with the next message.
    onEnd: (ctx, repo, key, outcome) => {
      if (ended || loadedObjective(repo) !== key) return;
      if (!questions.of(key)) reask(ctx, repo, true);
      loadContext(
        ctx,
        repo,
        endRequest(outcome.ended, outcome.reason),
        false,
        {
          summary: `Build · ${outcome.ended.says}`,
          ...(outcome.ended.level === "success"
            ? {}
            : { level: outcome.ended.level }),
        },
        // The build's last notice said it to the user, right before: only
        // where the chat did not take that one is this the line that does.
        !outcome.noticed,
      ).catch((error) =>
        // The loop's end is recorded; only telling the conversation failed.
        tell(
          ctx,
          `The build ended (${outcome.ended.says}) but the conversation could not be told: ${errorMessage(error)}. /obj status shows where it stands`,
          "warning",
        ),
      );
    },
  });
  const researchScopes = new Set<ExecutionScope>();
  const spikes = new SpikeRunner({
    // The ended spike's findings ride along with a turn of their own: the
    // discussion asked the question and waits for its answer. One that was
    // stopped (an archive, the session's end) answers nobody.
    onEnd: (ctx, repo, key, spike, outcome) => {
      // Once it is active no more, which is right after this.
      setImmediate(indicateSpikes, ctx);
      if (outcome.problem) tell(ctx, spikeLeft(spike, outcome), "warning");
      if (ended || outcome.stopped || loadedObjective(repo) !== key) return;
      const code =
        outcome.unsaved && saveFailure(spike) && spike.worktree
          ? ` Its code could not be saved (${saveFailure(spike)}), so its scratch worktree ${spike.worktree} is ${spike.state === "waiting" ? "its only copy" : "kept"}: say so.${spike.ref ? ` ${spike.ref} holds an earlier state of it.` : ""}`
          : spike.ref
            ? ` Its code is kept on ${spike.ref}, for reference only (git show ${spike.ref}).`
            : "";
      const [request, summary] =
        spike.state === "waiting"
          ? [
              `${spike.error ? `The last turn of spike ${spike.id} came to nothing (${spike.error}): what it found before stands. ` : ""}Spike ${spike.id} ${spikeLine(spike)}. Its findings are in obj_update read: spikes.${code} Tell the user what it found, what it only fakes, and how to look at it: ${spike.worktree && !spike.preparing ? `its worktree is ${spike.worktree}` : "its worktree could not be made again, so there is nothing to look at until it goes on, which makes it again with its code"}${spike.look ? `, and \`look\` says what to run or open there` : ""}. Then ask what they make of it, and end your turn. What they want changed continues it (obj_spike with \`spike\` and their \`feedback\`); what they say of it once they have seen enough ends it (obj_spike with \`spike\` and their words as \`judgement\`). The judgement is theirs: never give one for them, and plan nothing while it waits.`,
              `${spikeMark(spike)} · ${spike.question}`,
            ]
          : [
              `Spike ${spike.id} ended: ${spikeLine(spike)}. Its findings are in obj_update read: spikes.${code} Tell the user what it found; cite it as \`evidence\` on the decision or design point that rests on it.`,
              `${spikeMark(spike)} · ${spike.question}`,
            ];
      tellResult(
        ctx,
        repo,
        request,
        summary,
        // The spike is recorded; only telling the conversation failed.
        (error) =>
          tell(
            ctx,
            `Spike ${spike.id} ${spike.state === "waiting" ? "waits for you" : "ended"} (${spikeLine(spike)}) but its findings could not be sent: ${errorMessage(error)}. /obj status shows it`,
            "warning",
          ),
        // One that went on, or was ended, since says something else by now.
        () => {
          const now = loadSpikes(repo, key).find((s) => s.id === spike.id);
          return (
            now?.state === spike.state &&
            now.turns === spike.turns &&
            now.feedback?.length === spike.feedback?.length
          );
        },
      );
    },
    onKept: (ctx, _repo, _key, kept) => tell(ctx, kept.join("; "), "warning"),
    // Also while the session shuts down: a lost end is never silent.
    onLost: (ctx, _repo, _key, spike, error) => {
      setImmediate(indicateSpikes, ctx);
      tell(
        ctx,
        `Spike ${spike.id} ended but its end could not be recorded: ${errorMessage(error)}`,
        "error",
      );
    },
  });
  const investigations = new InvestigationRunner(
    (ctx, repo, key, request, end) => {
      setImmediate(indicateInvestigations, ctx, key);
      if (ended || loadedObjective(repo) !== key) return;
      const what = request.kind === "audit" ? "Audit" : "Investigation";
      const asked = JSON.stringify(request.question);
      const [summary, content] =
        "record" in end
          ? [
              `${what} ${end.record.number} ${end.record.status}`,
              `${what} ${end.record.number} of ${asked} is over and saved with the objective. Tell the user what it means for the discussion, as far as they do not know it yet:\n\n${JSON.stringify(end.record, null, 2)}`,
            ]
          : "stopped" in end
            ? [
                `${what} stopped`,
                `The user stopped the ${what.toLowerCase()} of ${asked}. It found nothing; do not start it again unless they ask.`,
              ]
            : [
                `${what} failed`,
                `The ${what.toLowerCase()} of ${asked} is over, and could not be recorded: ${errorMessage(end.error)}. Tell the user.`,
              ];
      const well =
        "record" in end ? end.record.status !== "failed" : "stopped" in end;
      // Without the instructions, which the conversation has: several may end at once.
      const message = {
        customType: "orca:context",
        content,
        display: true,
        details: (well
          ? { summary: `${summary} · ${request.question}` }
          : {
              summary,
              more: request.question,
              level: "warning",
            }) satisfies ContextDetails,
      };
      if ("stopped" in end) {
        pi.sendMessage(message, { triggerTurn: false, deliverAs: "followUp" });
        return;
      }
      results.add({
        ctx,
        key,
        message: async () =>
          ended || loadedObjective(repo) !== key ? undefined : message,
        failed: (error) =>
          tell(
            ctx,
            `${summary}, but the conversation could not be told: ${errorMessage(error)}`,
            "warning",
          ),
      });
    },
  );
  /** Says in the footer how many investigations run on objective `key`. */
  const indicateInvestigations = (ctx: ExtensionContext, key: string) => {
    if (ended) return;
    sayBeside(ctx);
    const { length } = investigations.of(key);
    ctx.ui.setStatus(
      "investigations",
      length ? investigatingIndicator(length) : undefined,
    );
  };
  // An investigation holds no lock: the surfaces of this load ask here.
  tellInvestigating((key) => !ended && investigations.of(key).length > 0);
  let spikesSaid: string | undefined;
  /**
   * Says in the footer which spikes run here on the loaded objective, when
   * that changed: as one begins, as its end is settled, and at each tick, so
   * that it goes however one ends.
   */
  const indicateSpikes = (ctx: ExtensionContext) => {
    if (ended) return;
    const key = loadedKey();
    const ids = [...spikes.active.values()]
      .filter((one) => one.key === key)
      .map((one) => one.spike.id);
    const says = ids.length ? spikesIndicator(ids) : undefined;
    if (says === spikesSaid) return;
    spikesSaid = says;
    ctx.ui.setStatus("spikes", says);
  };
  const owner = new ObjectiveOwner(
    (key) =>
      !ended &&
      currentRepo !== undefined &&
      loadedObjective(currentRepo) === key,
    (key) => [
      ...(loops.active.has(key) ? ["its build"] : []),
      ...[...spikes.active.values()]
        .filter((s) => s.key === key)
        .map((s) => `spike ${s.spike.id}`),
      ...investigations.of(key).map(() => "an investigation"),
    ],
    () => {
      const ctx = currentCtx;
      if (!ctx) throw new Error("No session started");
      const name = ctx.sessionManager.getSessionName();
      return { ...(name ? { name } : {}), cwd: ctx.cwd };
    },
    // Read-only until now, it could take no answer.
    (repo, key) => {
      if (currentCtx && loadedObjective(repo) === key) reask(currentCtx, repo);
    },
  );
  /**
   * Refuses what a command that outlived its session would begin: the
   * objectives are its successor's.
   */
  const assertLive = () => {
    if (ended) throw new Error("The session that ran this command has ended");
  };
  /**
   * Loads objective `key` (null: none) and takes its lease, then releases
   * those of objectives this session is done with. Returns why it is read-only
   * here, when another session owns it.
   */
  const load = (repo: Repository, key: string | null): string | undefined => {
    assertLive();
    const before = loadedObjective(repo);
    selectObjective(repo, key);
    // Answered here while it is loaded, and asked again with it.
    if (before && before !== key) questions.withdraw(before);
    // The footer says the spikes of the objective that is loaded.
    if (currentCtx) indicateSpikes(currentCtx);
    try {
      if (key !== null) {
        owner.claim(repo, key);
        if (currentCtx) askPlan(currentCtx, repo, key);
      }
      return undefined;
    } catch (error) {
      if (!(error instanceof ObjectiveUnavailable)) throw error;
      return error.message;
    } finally {
      owner.settle();
    }
  };
  /** Each running tool call's recorder of the models its agents run on, by call id. */
  const workers = new Map<string, (model: string) => void>();
  /**
   * An objective tool: its rows are the objective's, and its result
   * names the models of the agents it ran, streamed to the row as each
   * starts, and none when the session did the work itself. `execute` gets
   * the repository, looked up here so that no tool goes on when it was
   * cancelled during the lookup. Every call runs as the owner of the loaded
   * objective, which it must name, or not at all, but one that is `free`: it
   * only reads, or stops what runs here.
   */
  /** The writes of the objective, by reply: those of one share a row. */
  const writes = followCalls(pi, WRITES);
  const objTool = <P extends TSchema>({
    free = () => false,
    ...tool
  }: Omit<
    ToolDefinition<P>,
    "name" | "label" | "renderCall" | "renderResult" | "execute"
  > & {
    name: ObjectiveTool;
    free?(params: Parameters<ToolDefinition<P>["execute"]>[1]): boolean;
    execute(
      ...args: [...Parameters<ToolDefinition<P>["execute"]>, Repository]
    ): ReturnType<ToolDefinition<P>["execute"]>;
  }): ToolDefinition<P> => ({
    ...tool,
    label: TOOL_LABELS[tool.name],
    ...objectivePresentation(tool.name, writes),
    execute: async (id, params, signal, update, ctx) => {
      const models: string[] = [];
      workers.set(id, (model) => {
        if (models.includes(model)) return;
        models.push(model);
        update?.({ content: [], details: { models: [...models] } });
      });
      try {
        signal?.throwIfAborted();
        const repo = await getRepo(ctx);
        signal?.throwIfAborted();
        const run = () => tool.execute(id, params, signal, update, ctx, repo);
        const { objective } = params as { objective?: unknown };
        const output = free(params)
          ? await run()
          : await owner.during(
              repo,
              requireObjective(repo, String(objective)),
              tool.name,
              run,
            );
        return {
          ...output,
          details: {
            ...(output.details as ToolDetails | undefined),
            ...(models.length ? { models } : {}),
          },
        };
      } finally {
        workers.delete(id);
      }
    },
  });
  let currentRepo: Repository | undefined;
  /** The way in and out of the objectives' sessions, in a hub's terminal. */
  let visits: Visits | undefined;
  /** Whether this session is a hub: a terminal that hosts the objectives' sessions, outside their worktrees. */
  let asHub = false;
  // Completion has no context of its own; the session's last one stands in.
  let currentCtx: ExtensionContext | undefined;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  const unregisterContext = registerPullRequestContext(
    orcaPullRequestContext(pi, async (ctx, repo, key) => {
      await owner.during(
        repo,
        key,
        "final acceptance",
        async () =>
          (await loops.start(ctx, repo, key, { finalOnly: true, resume: true }))
            .done,
      );
    }),
  );
  // An objective's worktree is removed as its owner, and beside no work on it.
  const unregisterClaim = registerRemovalClaim(async (ctx, path) =>
    holdCheckout(owner, await getRepo(ctx), path),
  );
  let looked: Promise<unknown> = Promise.resolve();
  /** Answers in the order it was asked, so that no stop overtakes the start before it. */
  const getRepo = (ctx: ExtensionContext): Promise<Repository> => {
    const before = looked;
    const found = repository(pi, ctx.cwd);
    const repo = Promise.allSettled([found, before]).then(async () => {
      const was = currentRepo?.storage;
      currentRepo = await found;
      // Whose objectives wait here is this repository's.
      if (was !== currentRepo.storage) visits?.changed();
      return currentRepo;
    });
    looked = repo.catch(() => {});
    return repo;
  };
  /**
   * The loaded objective as the conversation reads it: its digest and
   * derived state, its records, and what research and investigations
   * found. A loaded objective whose records fail to read is no objective,
   * with the reason.
   */
  const objectiveSnapshot = async (repo: Repository) => {
    const key = loadedObjective(repo);
    if (!key) return { objective: null };
    try {
      const { records, state, digest } = await objectiveDigest(
        pi,
        repo,
        key,
        true,
      );
      return {
        objective: {
          key,
          owner: ownerLine(repo, key),
          state,
          digest,
          ...records,
          revisions: listRevisions(records.objective),
          // What a build waits for the model to decide, with obj_settle.
          toDecide: decisions.pending(key) ?? null,
          // What waits in the chat for the user's answer.
          asked: questions.of(key) ?? null,
          proposal: records.proposal ?? null,
          // What the review found in the plan that waits, or else in the
          // installed one, and what the planner says of it.
          review: planReviewed(repo, key, records) ?? null,
          research: loadResearch(repo, key) ?? null,
          investigations: loadInvestigations(repo, key).length,
          // What runs beside the conversation, and reports to it by itself.
          investigating: investigations.of(key).map((one) => one.question),
          planning: passes.active.has(key),
          // Each spike's verdict and answer; `read: spikes` has the rest.
          spikes: records.spikes.map(spikeSummary),
        },
      };
    } catch (error) {
      return { objective: null, problem: errorMessage(error) };
    }
  };
  /** What an objective's context message carries: no run-flow targets. */
  const objectiveContext = async (ctx: ExtensionContext, repo: Repository) => {
    const configured = resolveModels(ctx, repo);
    return {
      repository: repo,
      ...(await objectiveSnapshot(repo)),
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
      thinking: ctx.thinkingLevel,
      defaults: {
        // Research and investigations run on these rows.
        models: configured.models,
        modelFallbacks: configured.fallbacks,
        baseRef: defaultBase(worktrees.get()),
      },
    };
  };
  const contextMessage = async (
    ctx: ExtensionContext,
    repo: Repository,
    request: string,
    /** What its row says: a line, or what went wrong, whole. */
    said: string | ContextDetails = "Context loaded",
    /** False for what a notice in the chat says already: the model alone gets it. */
    display = true,
  ) => {
    const instructions = fs.readFileSync(
      new URL("./conversation.md", import.meta.url),
      "utf8",
    );
    const context = await objectiveContext(ctx, repo);
    const loaded = context.objective;
    const snapshot =
      loaded && JSON.stringify(loaded).length > 12000
        ? {
            objective: {
              key: loaded.key,
              owner: loaded.owner,
              state: loaded.state,
              digest: loaded.digest.slice(0, 4000),
              asked: loaded.asked,
              toDecide: loaded.toDecide && {
                id: loaded.toDecide.id,
                title: loaded.toDecide.title,
              },
              decisions: inForce(loaded.decisions)
                .filter((d) => d.state !== "deferred")
                .slice(-10)
                .map((d) => ({
                  id: d.id,
                  state: d.state,
                  question: d.question.slice(0, 240),
                  decision: d.decision?.slice(0, 240),
                  own: d.own && { by: d.own.by, behavior: d.own.behavior },
                })),
              detail:
                "Partial context. Use obj_context for complete records before editing, or obj_update to read one section.",
            },
          }
        : context;
    return {
      customType: "orca:context",
      content: `${instructions.trim()}\n\n## Conversation context\n\n${JSON.stringify({ request, capturedAt: new Date().toISOString(), ...snapshot }, null, 2)}`,
      display,
      details: typeof said === "string" ? { summary: said } : said,
    };
  };
  const loadContext = async (
    ctx: ExtensionContext,
    repo: Repository,
    request: string,
    triggerTurn: boolean | Ran,
    said?: string | ContextDetails,
    display = true,
  ) => {
    const key = loadedObjective(repo);
    const message = await contextMessage(ctx, repo, request, said, display);
    if (!ended && key === loadedObjective(repo)) {
      pi.sendMessage(
        typeof triggerTurn === "object"
          ? fromUser(message, triggerTurn)
          : message,
        { triggerTurn: triggerTurn !== false, deliverAs: "followUp" },
      );
    }
  };
  /**
   * `loadContext` for what came of something that ran beside the conversation:
   * in a turn of its own, once the session is idle.
   */
  const results = new HeldResults<OrcaResult>((message) =>
    pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" }),
  );
  const tellResult = (
    ctx: ExtensionContext,
    repo: Repository,
    request: string,
    said: string | ContextDetails,
    failed: (error: unknown) => void,
    /** Whether what it tells still holds, as it is about to be told. */
    still: () => boolean = () => true,
  ) => {
    const key = loadedObjective(repo);
    const moot = () => {
      if (ended || key !== loadedObjective(repo)) return true;
      try {
        return !still();
      } catch {
        return false;
      }
    };
    results.add({
      ctx,
      key: key ?? "",
      message: async () => {
        if (moot()) return undefined;
        const message = await contextMessage(ctx, repo, request, said);
        return moot() ? undefined : message;
      },
      failed,
    });
  };
  /**
   * Each new objective's provisioning, by key, while this session instance
   * lives: research waits for it after its own pass, so both run at once.
   * A later session reads the outcome from the objective's journal.
   */
  const provisioning = new Map<string, Promise<string | undefined>>();
  /** What the user is told of a provisioning that ran here and went wrong, by key. */
  const setupSaid = new Map<string, string>();
  /**
   * `text` about a failed setup as a hosted session says it: the doctor it
   * names runs in the hub, not in the room where this is read.
   */
  const inRoom = (text: string): string =>
    hostedObjective(pi) === undefined
      ? text
      : `${text}\nesc goes to the hub, where /health status runs.`;
  const provision = (repo: Repository, objective: Objective) => {
    assertLive();
    const release = owner.hold(repo, objective.key, "provisioning");
    const scope = new ExecutionScope();
    researchScopes.add(scope);
    setupSaid.delete(objective.key);
    provisioning.set(
      objective.key,
      provisionObjective(repo, objective, scope, (text) => {
        const said = inRoom(text);
        setupSaid.set(objective.key, said);
        // Whole, where it scrolls: a room shows only its first rows.
        try {
          if (!ended && hostedObjective(pi) !== undefined)
            objNotice(pi, said, "warning");
        } catch {
          // The session is over: the next one says that the setup failed.
        }
      }).finally(async () => {
        scope.close();
        await scope.drain();
        researchScopes.delete(scope);
        release();
      }),
    );
  };
  /** The worktree's provisioning warning: null when it succeeded. */
  const provisioningWarning = async (repo: Repository, key: string) => {
    const running = provisioning.get(key);
    const outcome = running
      ? ((await running) ?? null)
      : provisioningOutcome(repo, key);
    return outcome === undefined
      ? "Provisioning: did not report its end (interrupted, or another session's); the worktree may lack dependencies"
      : outcome;
  };
  /** `call`: the tool call whose row names the models its agents run on. */
  const snapshotAgent = (
    ctx: ExtensionContext,
    repo: Repository,
    signal: AbortSignal | undefined,
    call?: string,
  ): SnapshotAgent => {
    const agent = deps.agent ?? stageRunner(ctx);
    return {
      exec: pi,
      ctx,
      repo,
      agent: (request) => {
        const model = request.options.model ?? sessionModel(ctx);
        if (call !== undefined && model !== undefined)
          workers.get(call)?.(canonicalModel(model));
        return agent(request);
      },
      scopes: researchScopes,
      signal,
    };
  };
  const passes = new PlanningRunner(owner);
  /** The questions in this chat that wait for the user. */
  const questions = new ChatQuestions(() => {
    if (ended || !currentCtx) return;
    viewerChanged();
    sayAsked(currentCtx);
    currentCtx.ui.setStatus(
      "question",
      askedHere() || draftAsked() ? QUESTION_INDICATOR : undefined,
    );
  });
  const loadedKey = () =>
    (currentRepo && loadedObjective(currentRepo)) ?? undefined;
  /** What the loaded objective asks in this chat. */
  const askedHere = (): ChatQuestion | undefined => {
    const key = loadedKey();
    return key ? questions.of(key) : undefined;
  };
  /** Has the hub know what waits for the user here: the objective's question, and a pull request's draft. */
  const sayAsked = (ctx: ExtensionContext) => {
    const asked = askedHere();
    const draft = draftAsked();
    if (hostedObjective(pi) !== undefined)
      announceAsked(ctx, [
        ...(asked ? [asked] : []),
        ...(draft ? [draft] : []),
      ]);
  };
  // The draft of a pull request waits in this chat as the plan does.
  const unhearDrafts = onDraft(() => {
    if (ended || !currentCtx) return;
    sayAsked(currentCtx);
    currentCtx.ui.setStatus(
      "question",
      askedHere() || draftAsked() ? QUESTION_INDICATOR : undefined,
    );
  });
  /**
   * The approvals that are taken, by objective: each is work of this session
   * until all that it leads to has begun or come to nothing.
   */
  const answering = new Map<string, { key: string; done: Promise<void> }>();
  /** The plans this session took, or takes, on the approval given in advance. */
  const onWord = new Set<string>();
  /** The questions whose approval this session said was cut off. */
  const toldCutOff = new Set<string>();
  /** Has the loaded objective ask here what waits, as far as nothing else decides on it now. */
  const reask = (ctx: ExtensionContext, repo: Repository, again = false) => {
    const key = loadedObjective(repo);
    if (ended || !key || passes.active.has(key)) return;
    try {
      askPlan(ctx, repo, key, again);
    } catch (error) {
      tell(ctx, errorMessage(error), "error");
    }
  };
  /** When the chat got `question` as it would be put there now; undefined when it does not show it. */
  const shownAt = (
    ctx: ExtensionContext,
    question: DocumentData,
  ): number | undefined => {
    const entry = ctx.sessionManager
      .buildContextEntries()
      .findLast(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === ORCA_DOCUMENT &&
          isDeepStrictEqual(entry.data, question),
      );
    return entry && (Date.parse(entry.timestamp) || 0);
  };
  /** The entry that asks about the plan of `key` that `waits`, as it is posted now; none when it is not the one presented. */
  const entryOf = (
    repo: Repository,
    key: string,
    waits: NonNullable<ReturnType<typeof waitingPlan>>,
  ): DocumentData | undefined => {
    const plan = presentedPlan(repo, key, waits);
    // Its first line asks, so that its summary is the phases alone.
    return (
      plan && {
        ...asQuestion(waits.asks, plan, PLAN_ASKS),
        title: `${plan.name} · build it?`,
        summary: plan.summary,
      }
    );
  };
  /**
   * Has the plan of `key` that waits, if one does, asked about here. It is put
   * in the chat when that does not show it as it is, or `again`.
   */
  const askPlan = (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    again = false,
  ) => {
    // No approval could install it while a build runs, whose end asks again.
    if (answering.has(key) || loops.active.has(key)) return;
    const waits = waitingPlan(repo, key);
    if (!waits) {
      questions.withdraw(key);
      return;
    }
    const { asks, interrupted } = waits;
    const question = entryOf(repo, key, waits);
    if (!question) {
      journal(repo, key, "plan-outdated", { question: asks.id });
      questions.withdraw(key);
      objNotice(
        pi,
        "The plan that waited for you is not the one you were shown any more, so nothing asks for it. /obj start plans again.",
        "warning",
      );
      return;
    }
    // Made on an approval given in advance, and cut off before that was taken.
    if (cutOffAhead(repo, key, waits) && !onWord.has(asks.id)) {
      onWord.add(asks.id);
      // Whoever loads the objective is not held up by its build.
      setImmediate(() => {
        if (ended || loadedObjective(repo) !== key) return;
        buildAhead(ctx, repo, key).catch((error) => {
          if (ended) return;
          tell(ctx, errorMessage(error), "error");
          note(errorMessage(error));
        });
      });
      return;
    }
    // Told once: a question that `/tree` withdrew is asked again in silence.
    const cutOff =
      interrupted && !questions.of(key) && !toldCutOff.has(asks.id);
    if (cutOff) toldCutOff.add(asks.id);
    if (cutOff)
      objNotice(
        pi,
        "Your approval of this plan was recorded, but cut off before anything was installed. It waits again.",
        "warning",
      );
    const at = again || cutOff ? undefined : shownAt(ctx, question);
    if (at === undefined) postDocument(pi, question);
    // Beside a question of the repository's, the later of the two is the
    // one a message answers (`askedNow`).
    posted(asks.id, at);
    questions.ask(key, asks);
  };
  /**
   * The phase that a build of `key` stops after, by the `limits` of who orders
   * it. One the user wants changed first builds no more than the phase in
   * progress, and is not begun without one: then only the new plan goes on.
   */
  const lastPhase = (
    repo: Repository,
    key: string,
    limits: readonly string[],
  ): string | undefined => {
    const { plan, wanted } = loadRecords(repo, key);
    const active = plan?.phases.find((p) => p.state === "active");
    if (plan && wanted && !active) throw new NeedsPlan(WANTED);
    return firstLimit(plan, [
      ...limits,
      ...(wanted && active ? [active.id] : []),
    ]);
  };
  /**
   * Starts a build of `key` by the user's `order`, as every way that starts one
   * for them ends. How far it may go is written down first: whatever keeps this
   * build from starting, no other try by that message goes further.
   */
  const startBuild = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    order: Omit<BuildOrder, "words">,
    options: Omit<LoopStartOptions, "until"> = {},
  ): Promise<ActiveLoop> => {
    const limits = limitBuild(repo, key, order);
    const { plan } = loadRecords(repo, key);
    // An ad-hoc phase alone passes no other, and `until` may name its id to come.
    const own =
      options.adHoc && !plan?.phases.some(({ id }) => id === order.until);
    const until = own ? order.until : lastPhase(repo, key, limits);
    const loop = await loops.start(ctx, repo, key, {
      ...options,
      ...(until === undefined ? {} : { until }),
    });
    if (own && loop.adHoc)
      limitBuild(repo, key, { ...order, until: loop.adHoc.id });
    return loop;
  };
  /**
   * Has the build of `key` that runs stop where the user's `order` says now:
   * after the phase it names, or at the end of the plan. One from before that
   * build, or before another approval, only has it stop sooner. Returns the
   * phase it stops after; throws why it stays as it is.
   */
  const moveLimit = (
    repo: Repository,
    key: string,
    loop: ActiveLoop,
    { message, at, until }: Omit<BuildOrder, "words">,
  ): string | undefined => {
    const order = { message, at, until };
    // What they say to build is then the plan that waits, or this one.
    if (waitingPlan(repo, key)) throw new Error(ALREADY_RUNNING);
    const how = orderVoided(repo, key, order, true);
    if (how === "taken back" || until === undefined)
      assertHolds(repo, key, order, true);
    const was = loop.until();
    const limits = limitBuild(repo, key, order);
    const now = lastPhase(repo, key, [
      ...limits,
      ...(how && was !== undefined ? [was] : []),
    ]);
    if (until === undefined && now === was && !loop.stopping())
      throw new Error(ALREADY_RUNNING);
    loop.limit(now);
    return now;
  };
  /**
   * Approves the plan of `key` that waits as `question`, by the user's own
   * `words`, and starts its one build, which it resolves with. Only for an
   * order of theirs, or the approval they gave in advance (`ahead`), which the
   * caller has seen to. The approval is recorded first; what it throws says how
   * far it came, and is the caller's to tell.
   */
  const approve = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    {
      question,
      build,
      ahead,
      ...given
    }: BuildOrder & {
      question: string;
      /** Given before there was a plan: what the review still holds against it is said. */
      ahead?: { serious: string[] };
      /** What a stop holds for already, by whoever forgets it. */
      build?: BuildRequest;
    },
  ): Promise<ActiveLoop> => {
    const waits = waitingPlan(repo, key);
    if (waits?.question !== question)
      throw new Error("That plan does not wait for an approval any more");
    assertHolds(repo, key, given);
    const { words } = given;
    const settled = Promise.withResolvers<void>();
    answering.set(key, { key, done: settled.promise });
    sayBeside(ctx);
    let own: BuildRequest | undefined;
    try {
      // From here on `/obj stop` stops it. One that was asked for before was
      // about another plan.
      if (!build) {
        loops.cancel(key);
        own = loops.ask(key);
      }
      return await owner.during(repo, key, ANSWER, async () => {
        const outcome = await installApproved(
          pi,
          repo,
          key,
          question,
          given,
          // What no build of it could begin, or stop after, is not installed.
          ({ plan }, decisions) =>
            untilRefusal(
              plan,
              decisions,
              firstLimit(plan, limitsOf(repo, key, given)),
            ),
        ).catch((error) => {
          if (error instanceof StillWaits) throw error;
          throw new Error(`The plan was not installed: ${errorMessage(error)}`);
        });
        const { changed } = outcome;
        if (changed && !ended) {
          const fits = outcome.status === "installed";
          const say = (most?: number) =>
            `The repository's checks changed since plan ${waits.proposal} was made, which ${fits ? "still fits them" : "does not fit them any more"}: ${editsSay(changed, most)}`;
          objNotice(pi, say(), fits ? "info" : "warning", undefined, {
            closed: say(3),
          });
          note(say());
        }
        if (outcome.status === "outdated")
          throw new Outdated(changed && editsSay(changed, 3));
        const { plan, approval, problem } = outcome;
        const { title } = loadObjective(repo, key);
        // Until a build of it has started, the plan is only installed, and
        // one message says so with what keeps the build: no line of success
        // stands beside it.
        const unbuilt = (why: string) =>
          new Error(
            `Plan ${plan.proposal} is installed, but its build did not start: ${why.replace(/\.$/, "")}. Once that is settled, /obj start builds it.`,
          );
        if (approval === undefined)
          throw unbuilt(`Orca failed right after installing it (${problem})`);
        try {
          assertLive();
          return await startBuild(ctx, repo, key, given, {
            approval,
            asked: build ?? own,
            // "Building" is said once the build has started, and not before.
            begun: () => {
              const text = objectiveLines.planBuilding(
                title,
                plan.proposal,
                keptPhases(plan),
                ahead && { words, ...ahead },
              );
              // What stands open is said before the row is opened.
              const closed = text.split("\n", 2).join("\n");
              objNotice(
                pi,
                text,
                "info",
                undefined,
                ahead?.serious.length ? { closed } : {},
              );
            },
          });
        } catch (error) {
          throw unbuilt(errorMessage(error));
        }
      });
    } finally {
      if (own) loops.forget(key, own);
      answering.delete(key);
      settled.resolve();
      // What refused it before it was recorded leaves it waiting.
      reask(ctx, repo);
      sayBesideSoon(ctx);
    }
  };
  /**
   * Installs and builds the plan of `key` that waits, on the approval the user
   * gave in advance, by the path of any other. The chat gets the plan first, as
   * what it is and not as a question. Resolves with nothing when no such
   * approval stands, or nothing waits for one; throws `NotBuilt`.
   */
  const buildAhead = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
  ): Promise<{ proposal: number; loop: ActiveLoop } | undefined> => {
    const word = approvedAhead(repo, key);
    const waits = waitingPlan(repo, key);
    const plan = waits && presentedPlan(repo, key, waits);
    if (!word || !waits || !plan) return undefined;
    const { proposal, question } = waits;
    onWord.add(question);
    const { name, summary, details, serious } = plan;
    const posted: DocumentData = { title: name, summary, details };
    if (shownAt(ctx, posted) === undefined) postDocument(pi, posted);
    let loop: ActiveLoop;
    try {
      loop = await approve(ctx, repo, key, {
        question,
        ...word,
        ahead: { serious },
      });
    } catch (error) {
      throw new NotBuilt(proposal, word.words, errorMessage(error));
    }
    if (ended) return { proposal, loop };
    note(
      `Plan ${proposal} is installed and its build runs, on the approval the user gave in advance: ${JSON.stringify(word.words)}. The chat shows them the plan and says so.${serious.length ? ` These serious findings of its review stand open, did not hold it and are told there: ${JSON.stringify(serious)}` : ""}`,
    );
    return { proposal, loop };
  };
  /**
   * Tells the model what the chat shows the user already, never by a turn, and
   * at once: held for their next message (`nextTurn`) it would come after that,
   * and read as if what they answer had not been there as they wrote.
   */
  const note = (content: string) =>
    pi.sendMessage(
      // Without the instructions, which the conversation has.
      {
        customType: "orca:context",
        content: `[Orca] ${content}`,
        display: false,
      },
      { triggerTurn: false },
    );
  /**
   * What the model hears of plan `proposal`, which the chat shows the user. It
   * stands alone, since a compaction may have taken the instructions, and says
   * nothing of when a message was sent: `obj_start` knows that (`unseen`).
   */
  const waitsSays = (proposal: number): string =>
    `Plan ${proposal} is in the chat now and waits for the user's approval (see When a plan waits). A message of theirs that clearly says to build it is that approval: call obj_start.`;
  /** How a planning pass is made. */
  interface PassOptions {
    /** Hears that nothing refused it. */
    begun?: () => void;
    /**
     * Has every spike that is the user's to judge ended first, and hears of
     * each what the conversation has to know.
     */
    endSpikes?: (told: string) => void;
    /** Whether it takes the place of a pass that runs. */
    replaces?: boolean;
  }
  /**
   * The planning gate for objective `key`: its plan is asked about in the chat
   * once it is over.
   */
  const plan = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    { endSpikes, replaces, ...how }: PassOptions = {},
  ): Promise<PlanningOutcome | PassEnded> => {
    let presented = false;
    try {
      const outcome = await passes.run(
        repo,
        key,
        async (signal) => {
          sayBeside(ctx);
          // Part of the pass, so that whatever stops that stops this.
          if (endSpikes) await endOwedSpikes(ctx, repo, key, signal, endSpikes);
          return runGate(ctx, repo, key, signal, how);
        },
        replaces,
      );
      presented = outcome.status === "presented";
      return outcome;
    } finally {
      if (
        !ended &&
        loadedObjective(repo) === key &&
        !passes.active.has(key) &&
        // It is no question, and `planAndTell` builds it.
        !(presented && approvedAhead(repo, key))
      )
        askPlan(ctx, repo, key, presented);
      sayBesideSoon(ctx);
    }
  };
  const runGate = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    signal: AbortSignal,
    { begun }: { begun?: () => void },
  ): Promise<PlanningOutcome> => {
    let planned = false;
    return planObjective(
      {
        ...snapshotAgent(ctx, repo, signal),
        begun: () => {
          planned = true;
          // Another takes the place of one that waits.
          questions.withdraw(key);
          ctx.ui.setStatus("orca", PLANNING_INDICATOR);
          begun?.();
        },
      },
      key,
    ).finally(() => {
      if (planned && !ended) ctx.ui.setStatus("orca", undefined);
    });
  };
  /** The plan that waits for the user and goes before building the installed one. */
  const planWaits = (repo: Repository, key: string) =>
    planFirst(loadRecords(repo, key)) ? waitingPlan(repo, key) : undefined;
  /** What came of a planning pass, as the model is told. */
  const planningTold = (
    outcome: Awaited<ReturnType<typeof plan>>,
    summary: string,
    /** Whether the approval the user gave in advance still stands. */
    ahead: boolean,
  ): string => {
    switch (outcome.status) {
      case "presented":
        return waitsSays(outcome.proposal);
      case "outdated":
        return `The objective, its decisions, a spike they rest on, its branch or the repository's checks changed while plan ${outcome.proposal} was made, or a spike began that is the user's to judge, so it was not put to the user. It is kept as a proposal. Say in a line what changed, and ${ahead ? `${STANDS}: call obj_plan again now, without asking, unless a spike is theirs to judge first` : "ask whether to plan again, once no spike is theirs to judge any more"}.`;
      case "answered":
        return `The user approved plan ${outcome.proposal} meanwhile: the chat says what came of it.`;
      case "stopped":
      case "replaced":
        return "The planning was stopped, and nothing was installed. Plan again when they say go.";
      default:
        return `No plan validated:\n${summary}\nExplain what blocked it in plain terms; ${ahead ? `${STANDS}, for the plan that comes of settling that` : "plan again when they say go"}.`;
    }
  };
  /**
   * The gate, and then the conversation told what came of it, after `why`: by
   * a note, or in a turn of its own when the model asked for the plan
   * (`asked`), there is none, and it would otherwise never speak of it.
   * The user is told by a line where neither the plan nor a turn tells them.
   */
  const planAndTell = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    why: string,
    { asked = false, ...how }: PassOptions & { asked?: boolean } = {},
  ): Promise<
    | Awaited<ReturnType<typeof plan>>
    | { status: "built"; proposal: number; loop: ActiveLoop }
  > => {
    requireUI(ctx);
    let planned = false;
    const outcome = await plan(ctx, repo, key, {
      ...how,
      begun: () => {
        planned = true;
        how.begun?.();
      },
    });
    // What the user's approval did tells of itself, and so does the pass that
    // goes on in the place of this one.
    if (
      ended ||
      outcome.status === "answered" ||
      outcome.status === "replaced" ||
      answering.has(key)
    )
      return outcome;
    if (
      outcome.status === "presented" &&
      loadedObjective(repo) === key &&
      approvedAhead(repo, key)
    ) {
      const built = await buildAhead(ctx, repo, key);
      if (built) return { status: "built", ...built };
      askPlan(ctx, repo, key);
    }
    const ahead = approvedAhead(repo, key) !== undefined;
    const summary =
      outcome.status === "stopped"
        ? "Planning stopped"
        : planningSummary(outcome);
    const told = `${why} ${planningTold(outcome, summary, ahead)}`;
    const [first = "", ...rest] = summary.split("\n");
    const said: ContextDetails =
      outcome.status === "stopped"
        ? { summary }
        : {
            summary: first,
            ...(rest.length ? { more: rest.join("\n") } : {}),
            level: "warning",
          };
    if (outcome.status === "presented") {
      // The model's own call that only shows one again tells it so.
      if (!asked || planned) note(told);
      return outcome;
    }
    // Who stopped it knows.
    if (!asked && outcome.status !== "stopped")
      ctx.ui.notify(summary, "warning");
    // Nobody waits to be asked where their approval stands: the model goes on.
    if ((asked || ahead) && outcome.status !== "stopped")
      tellResult(ctx, repo, told, said, () => tell(ctx, summary, "warning"));
    else await loadContext(ctx, repo, told, false, said);
    return outcome;
  };
  /**
   * Starts the gate for the model and returns once it plans, or throws why it
   * cannot. What comes of it reaches the conversation when it is over; one that
   * came to its end without planning, as when a plan only had to be shown again,
   * is returned.
   */
  const planBeside = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    how: Omit<PassOptions, "begun">,
  ): Promise<Awaited<ReturnType<typeof planAndTell>> | undefined> => {
    const begun = Promise.withResolvers<undefined>();
    let plans = false;
    const pass = planAndTell(ctx, repo, key, "The planning is over.", {
      asked: true,
      ...how,
      begun: () => {
        plans = true;
        begun.resolve(undefined);
      },
    });
    pass.catch((error) => {
      if (!plans || ended) return;
      const unbuilt = error instanceof NotBuilt;
      const why = unbuilt
        ? error.message
        : `Orca could not plan, and installed nothing: ${errorMessage(error)}`;
      tellResult(
        ctx,
        repo,
        `The planning is over. ${why.replace(/\.$/, "")}. ${unbuilt && approvedAhead(repo, key) ? `${STANDS}. When that is put right by planning again, call obj_plan now, without asking; else tell the user in plain terms what is needed.` : "Tell the user in plain terms."}`,
        { summary: why, level: "error" },
        () => tell(ctx, why, "error"),
      );
    });
    return Promise.race([begun.promise, pass]);
  };
  /**
   * The first turn of a new objective's session, from when it is due until Pi
   * has it or it failed: the session is idle meanwhile, and its end would
   * leave the objective without its research.
   */
  let firstTurn: { key: string } | undefined;
  /** What runs here beside the conversation, builds aside: this session's end stops it. */
  const beside = (): {
    one: object;
    key: string;
    what: string;
    starts?: true;
    kind?: Beside["kind"];
  }[] => [
    ...(firstTurn
      ? [{ one: firstTurn, key: firstTurn.key, what: "its first turn" }]
      : []),
    ...[...loops.starting].map(([key, one]) => ({
      one,
      key,
      what: "the start of the build",
      starts: true as const,
    })),
    // One that builds is the start of that build already.
    ...[...answering.values()]
      .filter(({ key }) => !loops.starting.has(key))
      .map((one) => ({
        one,
        key: one.key,
        what: "the installation of the plan",
      })),
    ...[...passes.active.values()].map((one) => ({
      one,
      key: one.key,
      what: "the planning",
    })),
    ...[...investigations.active.keys()].map((one) => ({
      one,
      key: one.key,
      what: "an investigation",
      kind: "investigation" as const,
    })),
    ...[...spikes.active.values()].map((one) => ({
      one,
      key: one.key,
      what: `spike ${one.spike.id}`,
    })),
    // What one of them came to, until the conversation has its turn over it.
    ...results.pending
      .filter(({ asks }) => !asks)
      .map((one) => ({
        one,
        key: one.key,
        what: "the report of what just ended",
      })),
  ];
  const besideIds = new WeakMap<object, string>();
  let besideSaid = "[]";
  /** Has the hub know what it would stop with this session, when that changed. */
  const sayBeside = (ctx: ExtensionContext) => {
    if (ended || hostedObjective(pi) === undefined) return;
    const work = [
      ...beside(),
      // The session's own, which end with it as the others do.
      ...spawnedWork().map((one) => ({
        one,
        what: `the agent on ${one.title}`,
        starts: undefined,
        kind: undefined,
      })),
    ].map(({ one, what, starts, kind }) => {
      const id = besideIds.get(one) ?? randomUUID();
      besideIds.set(one, id);
      return {
        id,
        what,
        ...(starts ? { starts } : {}),
        ...(kind ? { kind } : {}),
      };
    });
    const said = JSON.stringify(work);
    if (said === besideSaid) return;
    announceBeside(ctx, work);
    besideSaid = said;
  };
  /**
   * The same once what goes on from here has begun: the planning in place of a
   * build, the report of what ended. The hub never takes the session for idle
   * in between.
   */
  const sayBesideSoon = (ctx: ExtensionContext) => setImmediate(sayBeside, ctx);
  /** How far the journal of each objective here has come, for what the user sends now; undefined while no repository is known. */
  const position = (): Mark | undefined => {
    const repo = currentRepo;
    if (!repo) return undefined;
    const hosted = hostedObjective(pi);
    const at = new Map<string, number>();
    for (const key of hosted ? [hosted] : objectiveKeys(repo))
      try {
        at.set(key, journalPosition(repo, key));
      } catch {
        // Whoever acts on that objective hears why it cannot be read.
      }
    return at;
  };
  /** The same as the model got the message it acts on, where nobody saw that one arrive: a template made another text of it. */
  let taken: { message?: string; mark: Mark | undefined } | undefined;
  /** What the user's message that the model acts on orders objective `key` by (`Order`). */
  const theirs = (repo: Repository, key: string) => {
    const mark = userMark() ?? taken?.mark;
    return {
      message: userMessage() ?? "",
      // One that is not in the mark was made since: all of its journal is.
      at: mark ? (mark.get(key) ?? 0) : journalPosition(repo, key),
    };
  };
  /**
   * `tookBack`, where this session owns the objective or can. Another's is
   * not written to: what runs here was stopped, and `failed` says the rest.
   */
  const takeBack = (
    repo: Repository,
    key: string,
    message?: string,
    /** The phase they had a build stop after with it: it starts none that goes further. */
    until?: string,
  ) => {
    try {
      owner.claim(repo, key);
    } catch (error) {
      return { stood: false, failed: errorMessage(error) };
    }
    const back = tookBack(repo, key, message);
    if (message !== undefined && until !== undefined && !back.failed)
      limitBuild(repo, key, {
        message,
        at: journalPosition(repo, key),
        until,
      });
    return back;
  };
  /**
   * The objective that is archived once the model is done, as the user `asked`
   * it to: that ends the session, or waits for its turn. Whatever they send or
   * stop before then takes it back, and the model asks for it again if they
   * still want it. Once `sent`, a hub that has not taken it yet hears that too.
   */
  let toArchive: { key: string; asked: number; sent?: true } | undefined;
  // `session/origin` has read the message already: what counts as theirs is its.
  pi.on("message_start", (_event, ctx) => {
    const message = userMessage();
    if (message !== taken?.message) taken = { message, mark: position() };
    if (!toArchive || !userBehind() || userAsked() === toArchive.asked) return;
    if (toArchive.sent) askArchive(ctx, false);
    toArchive = undefined;
  });
  // Before the hub hears that the turn is over: what it started goes on.
  pi.on("agent_settled", ({ aborted }, ctx) => {
    decisions.settled();
    sayBeside(ctx);
    if (!toArchive || toArchive.sent) return;
    const { key } = toArchive;
    if (aborted) toArchive = undefined;
    else if (hostedObjective(pi) !== undefined) {
      askArchive(ctx);
      toArchive.sent = true;
    } else {
      toArchive = undefined;
      void run(obj, `archive ${key}`);
    }
  });
  /** The spikes that keep a plan of `key` from being made: theirs to judge, or ended for it and not saved yet. */
  const unjudged = (repo: Repository, key: string) =>
    loadSpikes(repo, key).filter(
      (one) => spikeOwed(one) || spikeUnsettled(one),
    );
  /**
   * Ends, for the user, every spike of `key` that is theirs to judge and so
   * keeps a plan from being made, by the code of `/obj spike stop`. The planner
   * reads what each left, and `say` hears what the conversation has to know of
   * it. Throws where one goes on, or may still write: the plan would lack it.
   */
  const endOwedSpikes = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    signal: AbortSignal,
    say: (told: string) => void,
  ): Promise<void> => {
    const spike = (id: string) =>
      loadSpikes(repo, key).find((one) => one.id === id);
    try {
      const owed = unjudged(repo, key);
      // One that was ended for a plan before, while its processes went on.
      if (owed.some(spikeUnsettled)) await sweepSpikes(ownedExec, repo, key);
      for (const { id } of owed) {
        signal.throwIfAborted();
        const heard: string[] = [];
        const over =
          spikeOwed(spike(id) as Spike) &&
          (await obj.endSpike(repo, key, id, (text, level) => {
            heard.push(text);
            tell(ctx, text, level);
          }));
        const left = spike(id);
        if (!left || spikeOwed(left))
          throw new Error(
            `Spike ${id} could not be ended${heard.length ? `: ${heard.at(-1)}` : ""}`,
          );
        // Also one that was over by then, or whose session had died.
        keepForPlan(repo, key, id);
        if (spikeUnsettled({ ...left, forPlan: true }))
          throw new Error(
            `Spike ${id} is stopped, but some of its processes still run (${left.undrained}), so what it wrote is not saved yet. End them and ask again: its worktree is ${left.worktree}`,
          );
        say(
          `${over ? over.told : `Spike ${id} is over (${spikeLine(left)}).`} The planner reads what it left.`,
        );
      }
    } finally {
      indicateSpikes(ctx);
    }
  };
  /**
   * Goes on with objective `key` by where it stands, for `/obj start` and for
   * the hub: plans it when no plan is installed, one waits, or only a new one
   * goes on, and builds it otherwise. What the user's `order` approves is
   * installed and built: the plan that waits, unless it only came after the
   * command, or the one that is made now, by their approval in advance. With
   * `until`, which is about a plan there is, it plans on that approval alone.
   * Nothing is done for an order that holds no more (`assertHolds`); one that is
   * taken back while this waits for its turn only plans. `planning` hears that
   * it plans, once what they approved of that plan is recorded. Resolves with the build,
   * or with nothing once a plan waits for the user; what it throws says how far
   * it came.
   */
  const goOn = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    {
      until,
      why,
      order: { words, approves, ...theirs },
      endSpikes = false,
      plan: only,
      phase,
      build = loops.ask(key),
    }: GoOnRequest,
    planning: (because?: string) => void,
  ): Promise<{ loop: ActiveLoop; approved?: number } | undefined> => {
    const ahead = words !== undefined && approves === "ahead";
    const order = { ...theirs, ...(until === undefined ? {} : { until }) };
    /** The plan their word approved in vain, which uses that word up no more than one that waits. */
    let outdated = false;
    const same = () => {
      if (build.signal.aborted)
        throw new Error("Stopped before anything was started");
      const how = orderVoided(repo, key, order, true);
      if (how === "answered") throw refusal(refusals.wordUsed);
      return how === undefined;
    };
    const approval = words === undefined ? undefined : { words, ...order };
    const feedback = only?.feedback;
    /** Whether the spikes they want ended first are not over yet. */
    const ends = endSpikes && unjudged(repo, key).length > 0;
    /** Whether what they want is another plan than the one that is made now. */
    const replaces = passes.active.has(key) && (feedback !== undefined || ends);
    try {
      requireUI(ctx);
      if (!same()) throw refusal(refusals.wordTakenBack);
      if (phase) {
        if (passes.active.has(key)) throw refusal(refusals.planning);
        // With `until` it goes on into the installed plan.
        if (until !== undefined && planWaits(repo, key))
          throw refusal(refusals.planWaits);
        return {
          loop: await startBuild(ctx, repo, key, order, {
            adHoc: phase,
            asked: build,
          }),
        };
      }
      // Before anything that may fail: the plan it is about is built no more.
      if (feedback !== undefined && !loops.active.has(key))
        wantChanged(repo, key, feedback);
      let because: string | undefined;
      if (passes.active.has(key) && !replaces) {
        if (!ahead || !approval) throw refusal(refusals.planning);
        // What is planned already is built once it is ready.
        approveAhead(repo, key, approval);
        planning();
        return undefined;
      }
      const waits = only || replaces || ends ? undefined : planWaits(repo, key);
      if (waits !== undefined && approval && (ahead || waits.at < approval.at))
        try {
          const loop = await approve(ctx, repo, key, {
            question: waits.question,
            ...approval,
            build,
          });
          note(
            `The user approved plan ${waits.proposal} ${ahead ? "from the hub" : "with /obj start"}: it is installed, and its build runs.`,
          );
          return { loop, approved: waits.proposal };
        } catch (error) {
          if (!(error instanceof Outdated) || (until !== undefined && !ahead))
            throw error;
          outdated = true;
          because = error.why;
        }
      else if (until !== undefined && waits !== undefined)
        throw new Error(
          "Not started: a newer plan came into the chat since you asked. Look at it there and run /obj start again, or say what to change.",
        );
      const plans =
        only !== undefined ||
        replaces ||
        outdated ||
        planFirst(loadRecords(repo, key));
      if (!plans || (until !== undefined && !ahead))
        try {
          if (ends) await endOwedSpikes(ctx, repo, key, build.signal, note);
          return {
            loop: await startBuild(ctx, repo, key, order, {
              resume: true,
              asked: build,
            }),
          };
        } catch (error) {
          if ((until !== undefined && !ahead) || !(error instanceof NeedsPlan))
            throw new Error(
              `Orca could not start the build: ${errorMessage(error)}`,
            );
          because = error.why;
          // `start` forgot it, and what follows can be stopped too.
          loops.expect(key, build);
        }
      // Whatever comes of this pass, or of this session before it, it stands
      // for the plan they asked for.
      if (same() && ahead && approval) approveAhead(repo, key, approval);
      planning(because);
      // What is planned is what a turn in progress leaves; a pass that is to
      // go would come to its plan meanwhile.
      if (!replaces) await asObjContext(ctx).waitForIdle();
      assertLive();
      same();
    } finally {
      // It builds, came to nothing, or it is the planning that a stop ends.
      loops.forget(key, build);
    }
    let outcome: Awaited<ReturnType<typeof planAndTell>>;
    try {
      outcome = await planAndTell(ctx, repo, key, why, {
        replaces,
        ...(endSpikes ? { endSpikes: note } : {}),
      });
    } catch (error) {
      if (error instanceof NotBuilt) {
        note(error.message);
        throw error;
      }
      throw new Error(
        `Orca could not plan, and installed nothing: ${errorMessage(error)}`,
      );
    }
    if (outcome.status === "invalid") throw new NoPlan(outcome);
    return outcome.status === "built"
      ? { loop: outcome.loop, approved: outcome.proposal }
      : undefined;
  };
  // The finished phases of this chat, by run: those of one share a row.
  const phases = new PhaseRows();
  phases.feed = followEntries(pi, phases);
  registerRenderers(pi, phases);
  registerHubRows(pi);
  const health = registerHealth(pi, {
    ...(deps.agent ? { agent: deps.agent } : {}),
    ...(deps.home ? { home: deps.home } : {}),
  });
  pi.registerFlag(OBJECTIVE_FLAG, {
    description:
      "Set by Orca for the background session of an objective, by its key",
    type: "string",
  });
  pi.registerFlag(BEGIN_FLAG, {
    description: "Set by Orca beside it for an objective just created",
    type: "boolean",
  });
  /** The first turn of a new objective's session, once every extension is up. */
  let begin: (() => Promise<void>) | undefined;
  pi.on("resources_discover", () => {
    const start = begin;
    begin = undefined;
    // Pi goes on with its own start first.
    if (start) setImmediate(() => void start());
  });
  /**
   * What the hub asks of this session itself. The user is behind a start it
   * asks for, as the hub saw to; that it may run is decided here.
   */
  receiveHubMessages(pi, async (ctx, asked: HubRequest, planning) => {
    if ("sent" in asked) return handOn(asked.sent.words, asked.sent.question);
    const repo = await getRepo(ctx);
    const key = requireObjective(repo, hostedObjective(pi) ?? "");
    if ("halt" in asked)
      // Always taken: beside their approval of a plan too, which nothing else is.
      return halt(ctx, repo, key, asked.halt);
    if ("stop" in asked) {
      const loop = loops.active.get(key);
      if (!loop || runningBuild(repo, key) !== asked.stop)
        throw new Error("That build is over");
      const { now = false, after = now ? undefined : loop.current() } = asked;
      // Without a named phase it is the one of now, wherever that is.
      loop.stop(now ? "now" : "after", asked.after);
      const { failed } = asked.message
        ? takeBack(repo, key, asked.message, after)
        : {};
      return {
        ...(after === undefined ? {} : { after }),
        ...(failed ? { failed } : {}),
      };
    }
    const { words, message, at, ...start } = asked.start;
    const runs = loops.active.get(key);
    if (runs && !start.phase && !start.plan) {
      const until = moveLimit(repo, key, runs, {
        message,
        at,
        until: start.until,
      });
      return {
        phases: runs.phases,
        build: runningBuild(repo, key) ?? "",
        moved: until === undefined ? {} : { until },
      };
    }
    const built = await owner.during(repo, key, "a start", () =>
      goOn(
        ctx,
        repo,
        key,
        {
          ...start,
          order: { message, at, words, approves: "ahead" },
          why: "The user asked the hub to start this objective.",
        },
        planning,
      ),
    );
    return (
      built && {
        phases: built.loop.phases,
        build: runningBuild(repo, key) ?? "",
        ...(built.approved === undefined ? {} : { approved: built.approved }),
      }
    );
  });
  /**
   * Stops for the user what of objective `key` runs while no build does, or
   * starts one: of what is `known`, if that is said. It takes back what they
   * ordered until now, in `message` or before it, also where nothing runs yet.
   */
  const stopBeside = (
    repo: Repository,
    key: string,
    message: string | undefined,
    known: (one: unknown) => boolean = () => true,
  ): Halted => {
    const pass = passes.active.get(key);
    const starting = loops.cancel(key);
    // It may wait for its turn while the objective is still planned.
    if (pass && (!starting || known(pass))) pass.stop();
    const count = starting || pass ? 0 : investigations.stop(key);
    const { stood, failed } = takeBack(repo, key, message);
    const also = failed
      ? `. ${failed}`
      : stood
        ? ". Their approval in advance is taken back with it"
        : "";
    const said = (what: string, row: string, stopped = true): Halted => ({
      stopped,
      what: `${what}${also}`,
      row: failed ? `${row}\n! ${failed}` : row,
    });
    if (starting)
      return said(
        "the build, before it began; an installed plan stays",
        "Build stopped before it began",
      );
    if (pass)
      return said("the planning; nothing was installed", "Planning stopped");
    const what = `${count} investigation${count === 1 ? "" : "s"}`;
    if (count) return said(what, `Stopped ${what}`);
    return stood
      ? TAKEN_BACK
      : said(
          "nothing: no build, no planning and no investigation runs",
          "Nothing runs that could be stopped",
          false,
        );
  };
  /** Stops for the user what of objective `key` is no running build (`Halt`). */
  const halt = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    { approval, spike, message }: Halt,
  ): Promise<Halted> => {
    if (approval) {
      // What is built on it right now has not begun yet.
      const starting = answering.has(key) && loops.cancel(key);
      const { stood, failed } = takeBack(repo, key, message);
      if (failed)
        return {
          stopped: starting,
          what: `${starting ? "the build, before it began. " : "nothing. "}${failed}`,
          row: failed,
        };
      return stood || starting
        ? TAKEN_BACK
        : {
            stopped: false,
            what: "nothing: no plan was approved in advance. A plan waits for their approval, and a build that runs is stopped by name",
            row: "Nothing was approved in advance",
          };
    }
    if (spike !== undefined) {
      const said: string[] = [];
      const ended = await obj.endSpike(repo, key, spike, (text) =>
        said.push(text),
      );
      indicateSpikes(ctx);
      if (!ended) throw new Error(said.join("\n"));
      if (loadedKey() === key)
        await loadContext(ctx, repo, ended.told, false, ended.row);
      return { stopped: true, what: ended.told, row: ended.row };
    }
    if (loops.active.has(key))
      throw new Error("Not stopped: its build began meanwhile");
    return stopBeside(repo, key, message);
  };
  // The footer indicator wears its status table row's color.
  setStatusColor("orca", indicatorColor);
  setStatusColor("investigations", indicatorColor);
  setStatusColor("research", indicatorColor);
  setStatusColor("spikes", indicatorColor);
  setStatusColor("question", indicatorColor);
  /** What the doctor goes by in this session. */
  const doctorDeps = (ctx: ExtensionContext): DoctorCommandDeps => ({
    pi,
    agent: deps.agent ?? stageRunner(ctx),
    scopes: researchScopes,
    ...(deps.home ? { home: deps.home } : {}),
    // `/obj new`'s own path: the same checks, and into its session.
    create: (ctx, repo, idea, title) => {
      // The doctor read for a while: a session that ended begins nothing.
      assertLive();
      return obj.create(asObjContext(ctx), repo, idea, undefined, title);
    },
    live: assertLive,
    // The footer and the view follow at once, with what git says now:
    // the doctor may have seen the trunk move, which no file shows.
    changed: () => void refreshHealth(),
    // An objective's session shows its user nothing: its hub's chat asks.
    asks: () => hostedObjective(pi) === undefined,
  });
  pi.registerTool({
    name: "health_answer",
    label: healthToolLabel("health_answer"),
    ...healthToolPresentation("health_answer"),
    executionMode: "sequential",
    description:
      "Passes on the user's reply to what /health setup asks them in the chat: its proposal of a setup script, of checks or of both for this repository, or what it could not work out. Call it only when their message clearly answers that document: `install-both`, `install-setup` or `install-checks` when they say to install, `again` when they say what to change or answer its open questions (Orca works it out again with their own words), `decline` when they clearly do not want it. It is refused unless that message was sent with the document in the chat before them, and it installs exactly what the document showed. Never call it for a question about the proposal or a yes with a condition.",
    parameters: Type.Object(
      {
        reply: Type.Union(DOCTOR_ANSWERS.map((one) => Type.Literal(one))),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      if (!userBehind()) throw refusal(refusals.doctorNotAsked);
      signal?.throwIfAborted();
      const repo = await getRepo(ctx);
      const { summary, told } = await answerDoctor(
        ctx,
        doctorDeps(ctx),
        repo,
        params.reply,
        userSaw(),
        signal,
      );
      const result = toolResult(
        { reply: params.reply, result: summary },
        summary,
      );
      // What was installed, or declined, is a notice of its own.
      return told
        ? { ...result, details: { ...result.details, told } }
        : result;
    },
  });
  /** The marks of health items, one after the other: keys pressed in a row end in their order. */
  let marking: Promise<void> = Promise.resolve();
  /** `/orca init` and every verb of `/health`, for a command and for a tool alike. */
  const doctor = (
    ctx: ExtensionContext,
    request: DoctorRequest,
    more: Pick<DoctorCommandDeps, "heard" | "silent" | "handsOn"> = {},
    /** The run that asked, for a tool: one that was stopped begins nothing. */
    signal?: AbortSignal,
  ): Promise<void> => {
    const run = async () => {
      // A mark waits for those before it, and its turn may be over by then.
      signal?.throwIfAborted();
      return runDoctor(ctx, { ...doctorDeps(ctx), ...more }, request);
    };
    if (!isDoctorMark(request.verb)) return run();
    const mine = marking.then(run);
    marking = mine.catch(() => {});
    return mine;
  };
  /**
   * What a tool answers with after it ran a verb of `/health`: the lines the
   * verb said, which the user has in the chat as after their own command.
   */
  const asTool = async (
    ctx: ExtensionContext,
    request: DoctorRequest,
    signal: AbortSignal | undefined,
    silent = false,
  ) => {
    signal?.throwIfAborted();
    const said: string[] = [];
    let failed = false;
    const ran = doctor(
      ctx,
      request,
      {
        heard: (text, level) => {
          said.push(text);
          failed ||= level === "error";
        },
        ...(silent ? { silent } : {}),
        // An objective is the hub's own tool's to make.
        handsOn: asHub,
      },
      signal,
    );
    // A stop ends the turn, not what was begun: as after the user's command,
    // the chat says what comes of it.
    await (signal
      ? Promise.race([
          ran,
          new Promise<never>((_resolve, reject) => {
            const stop = () => reject(signal.reason);
            if (signal.aborted) stop();
            else signal.addEventListener("abort", stop, { once: true });
            void ran.then(
              () => signal.removeEventListener("abort", stop),
              () => signal.removeEventListener("abort", stop),
            );
          }),
        ])
      : ran);
    const text = said.join("\n\n") || "Nothing to say.";
    // A look that found nothing by that name is no failure to show the user.
    if (failed && !silent) throw new Error(text);
    // The row says what came of it: the last line said, not the first.
    return toolResult(
      { result: text },
      said.at(-1)?.split("\n")[0] ?? "Nothing to say",
    );
  };
  pi.registerTool({
    name: "health_look",
    label: healthToolLabel("health_look"),
    ...healthToolPresentation("health_look"),
    description:
      "Reads what is wrong with Orca's setup in this repository, as /health status says it: what blocks a build first, then the saved reports with their ids. With `id`, one item whole, with what fixes it. It only reads, and puts nothing in the chat.",
    parameters: Type.Object(
      { id: Type.Optional(Type.String({ minLength: 1 })) },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal, _update, ctx) =>
      asTool(
        ctx,
        params.id === undefined
          ? { verb: "list" }
          : { verb: "show", id: params.id },
        signal,
        true,
      ),
  });
  pi.registerTool({
    name: "health_fix",
    label: healthToolLabel("health_fix"),
    ...healthToolPresentation("health_fix"),
    executionMode: "sequential",
    description:
      "Runs the fix of a health item, as /health setup, /health fix <id> and /orca init do, and only when the user asks for it: it is refused in a turn that did not come from them, and is not asked about again. `setup` works out the setup script and the checks anew, which takes minutes, and keeps a script that is only out of date and still works; an id from health_look runs that item's fix. It installs nothing: what it proposes is put before the user in the chat, and their reply decides (health_answer). `init` does what /orca init does: it says what is wrong, and works the setup out only where it lacks something. For a report that an objective fixes, the hub starts nothing and answers with the data for hub_new. An objective's session cannot run it: say in a line that the hub does, once they ask there.",
    parameters: Type.Object(
      { id: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      if (!userBehind()) throw refusal(refusals.healthNotAsked);
      const { id } = params;
      // What it asks is put before the user, and those who read here cannot see it.
      if (hostedObjective(pi) !== undefined)
        throw refusal(refusals.healthInHub);
      return asTool(
        ctx,
        id === "init" ? { verb: "init" } : { verb: "fix", id },
        signal,
      );
    },
  });
  pi.registerTool({
    name: "health_mark",
    label: healthToolLabel("health_mark"),
    ...healthToolPresentation("health_mark"),
    executionMode: "sequential",
    description:
      "Records what the user decided about one health item, as /health done, dismiss and reopen do, and only when they say so: it is refused in a turn that did not come from them, and is not asked about again. `done` says it is fixed, `dismiss` hides it, `reopen` takes either back.",
    parameters: Type.Object(
      {
        mark: Type.Union(DOCTOR_MARKS.map((one) => Type.Literal(one))),
        id: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      if (!userBehind()) throw refusal(refusals.healthNotAsked);
      return asTool(ctx, { verb: params.mark, id: params.id }, signal);
    },
  });
  const orca = createOrcaCommand({
    pi,
    getRepo,
    doctor,
    rowChoices: async (rows, harness) => {
      const ctx = currentCtx;
      if (!ctx) return { models: [], thinking: [] };
      // The rows' stored harnesses, when the repository can be located.
      const repo = currentRepo ?? (await getRepo(ctx).catch(() => undefined));
      return rowChoices(ctx, repo, rows, harness);
    },
  });
  const healthCommand = createHealthCommand({
    doctor,
    healthIds: async () => health.ids(),
  });
  const obj = createObjCommand({
    pi,
    getRepo,
    owner: {
      during: async (...action) => {
        assertLive();
        return owner.during(...action);
      },
    },
    load,
    loadContext,
    provision,
    goOn,
    moveLimit,
    position,
    over: () => ended,
    planning: (key) => passes.active.get(key),
    investigations,
    loops,
    spikes,
    hosted: () => hostedObjective(pi),
    hub: () => pi.getActiveTools().includes("hub_new"),
    visits: () => visits,
    retire: (repo, key) => {
      const raised = retire(objectiveHost(), repo, key);
      visits?.changed();
      return raised;
    },
    saidProblems: (repo, key) => {
      saidProblems(objectiveHost(), repo, key);
      visits?.changed();
    },
    opened: (repo, key, say) => {
      const kept = objectiveHost().get(repo, key);
      if (kept) readUnread(kept, say);
      visits?.changed();
    },
    keeps: (repo, key) => {
      const kept = objectiveHost().get(repo, key);
      if (!kept?.over) return kept !== undefined;
      try {
        // The lease is this process's only when this session took it.
        assertHeld(repo, key);
        return false;
      } catch {
        return true;
      }
    },
    created: (repo, key) => objectiveHost().created(repo, key),
    refused: (repo, worktree) =>
      hostingRefused(pi, repo, worktree, deps.sessions?.entry),
    session: hostedSession,
    loadedKey,
    waitingSpikes: () => {
      const key = loadedKey();
      if (!currentRepo || !key) return [];
      try {
        return loadSpikes(currentRepo, key)
          .filter(spikeWaits)
          .map((spike) => spike.id);
      } catch {
        return [];
      }
    },
  });
  /**
   * Runs `/obj`, or `/orca`, for who gave it in this Pi: typed, by a key of the `o` view, or
   * in a room. Called at once and not through Pi's queue, which would forget
   * which key it was, and so whether the user went on since (`movable`).
   */
  const run = async (
    command: Pick<DefinedCommand<ObjContext>, "handler">,
    args: string,
  ): Promise<void> => {
    const ctx = currentCtx;
    if (!ctx) return;
    // Nobody waits for it, and it may outlive its session.
    try {
      await runCommand(asObjContext(ctx), (c) => command.handler(args, c));
    } catch (error) {
      tell(ctx, errorMessage(error), "error");
    }
  };
  pi.registerTool(configTool(pi, getRepo));
  for (const command of [orca, obj, healthCommand])
    pi.registerCommand(command.name, {
      description: command.description,
      handler: (args, ctx) =>
        runCommand(ctx, (ctx) => command.handler(args, ctx)),
      getArgumentCompletions: command.getArgumentCompletions,
    });
  registerSlashAlias(pi, {
    name: "orca",
    description: "Orca: /orca [init|config] …",
    verbs: { names: orca.verbs },
    // As `/obj`: a fix that goes into an objective knows the key that asked.
    run: (args) => void run(orca, args),
  });
  registerSlashAlias(pi, {
    name: "health",
    description:
      "Health: /health [status|setup|fix|done|dismiss|reopen] …, bare for the view",
    verbs: { names: healthCommand.verbs },
    run: (args) => void run(healthCommand, args),
  });
  registerSlashAlias(pi, {
    name: "obj",
    description:
      "Objectives: /obj [new|open|close|start|stop|status|spike|archive] …",
    verbs: { names: obj.verbs },
    run: (args) => void run(obj, args),
  });
  pi.registerTool(
    objTool({
      name: "obj_investigate",
      description:
        "Run a research agent for codebase questions, which can run commands to look things up and changes nothing, in an isolated snapshot of the objective branch's tip, or an independent audit agent for the loaded objective (pass `objective`, its key), which reads that tip and changes nothing. Returns at launch; a message brings the findings when it ends, and they are saved with the objective. `model`, `harness` and `thinking` are for this one agent, only as the user named them.",
      parameters: Type.Object(
        {
          objective: objectiveKeySchema,
          kind: Type.Union([Type.Literal("research"), Type.Literal("audit")]),
          question: Type.String({ minLength: 1 }),
          ...namedParameters,
        },
        { additionalProperties: false },
      ),
      execute: async (id, params, signal, _update, ctx, repo) => {
        const { objective, kind, question, ...named } = params;
        const key = requireObjective(repo, objective);
        const { row, runs } = namedChoice(
          ctx,
          resolveModels(ctx, repo),
          kind === "audit" ? "plan-review" : "research",
          named,
        );
        const model = row.model ?? sessionModel(ctx);
        signal?.throwIfAborted();
        await investigations.start(snapshotAgent(ctx, repo, undefined), key, {
          kind,
          question,
          named,
        });
        indicateInvestigations(ctx, key);
        if (model !== undefined) workers.get(id)?.(canonicalModel(model));
        return toolResult(
          {
            objective: key,
            status: "started",
            ...(runs ? { runs: runsOn(runs) } : {}),
            next: "A message brings the findings when it ends. Until then say nothing that rests on them, and do not ask for it again",
          },
          `${kind === "audit" ? "Audit" : "Investigation"} started · ${question}${runs ? ` · ${runsOn(runs)}` : ""}`,
        );
      },
    }),
  );
  pi.registerTool(
    objTool({
      name: "obj_spike",
      description:
        "A spike of the loaded objective (pass `objective`, its key): one question answered by experiment, by a writing agent in a scratch worktree at the objective branch's tip, within a timebox of `minutes` (default 20, at most 120). Four calls. Start one with `question`: it returns at launch and the findings arrive when its agent has answered, saved with the objective as S<n>, its code on a ref of its own for reference only. With `judge: true` it is the user's to judge (a prototype, a mock, anything to look at): when its agent has answered it waits, its worktree kept for them to look at. Continue one that waits with `spike` (its id) and `feedback`, what the user wants changed: another turn in the same worktree, in a new timebox. End one that waits with `spike` and `judgement`, the user's own words on it, also when they say to skip it: only in a turn the user began. End one early or unjudged with `spike` and `stop: true`, whether it runs or waits, when the user says so: its code and what it found by then are kept, as `/obj spike stop` does. `model`, `harness` and `thinking` are for a start or a further turn, only as the user named them: they hold for that spike and its later turns. No other combination is taken.",
      parameters: Type.Object(
        {
          objective: objectiveKeySchema,
          question: Type.Optional(Type.String({ minLength: 1 })),
          minutes: Type.Optional(
            Type.Integer({ minimum: 1, maximum: MAX_MINUTES }),
          ),
          judge: Type.Optional(Type.Boolean()),
          spike: Type.Optional(spikeId),
          feedback: Type.Optional(Type.String({ minLength: 1 })),
          judgement: Type.Optional(Type.String({ minLength: 1 })),
          stop: Type.Optional(Type.Literal(true)),
          ...namedParameters,
        },
        { additionalProperties: false },
      ),
      execute: async (id, params, signal, _update, ctx, repo) => {
        const key = requireObjective(repo, params.objective);
        const { question, minutes, judge, feedback, judgement, stop } = params;
        const { model: named, harness, thinking } = params;
        const asked = { model: named, harness, thinking };
        const box = {
          ...(minutes === undefined ? {} : { minutes }),
          named: asked,
        };
        // What ends a spike runs outside its scope, and Pi's own exec would
        // let it outlive a quit.
        const run = {
          ...snapshotAgent(ctx, repo, signal, id),
          exec: ownedExec,
        };
        // Which of the four it is, by what it names: nothing is guessed.
        if (params.spike === undefined) {
          if (feedback !== undefined || judgement !== undefined || stop)
            throw new Error(
              `${refusals.spikeUnnamed.model}: name it in \`spike\``,
            );
          if (question === undefined)
            throw new Error(
              `${refusals.spikeUnasked.model}; to continue or end one that waits, name it in \`spike\``,
            );
        } else {
          if (question !== undefined || judge !== undefined)
            throw new Error(
              `Spike ${params.spike} keeps its question and who judges it${advice.keepsQuestion}, or start another spike with \`question\``,
            );
          const said = [feedback, judgement, stop].filter(
            (one) => one !== undefined,
          );
          if (said.length !== 1)
            throw new Error(
              `${refusals.spikeUnsaid.model} ${params.spike} changed: it goes on), \`judgement\` (their words on it: it ends) and \`stop\` (they want it ended as it is), not ${said.length ? "more than one" : "none"}`,
            );
          if (feedback === undefined && (minutes !== undefined || names(asked)))
            throw refusal(refusals.spikeEndTurned);
        }
        if (params.spike !== undefined && stop) {
          if (!userBehind()) throw refusal(refusals.spikeStopNotAsked);
          const said: string[] = [];
          const ended = await obj.endSpike(repo, key, params.spike, (text) =>
            said.push(text),
          );
          if (!ended) throw new Error(said.join("\n"));
          indicateSpikes(ctx);
          return toolResult(
            {
              objective: key,
              status: "ended",
              spike: params.spike,
              told: ended.told,
              said: said.at(-1),
            },
            `${ended.row} on your word`,
          );
        }
        if (params.spike !== undefined && judgement !== undefined) {
          if (!userBehind()) throw refusal(refusals.notJudged);
          const { spike, outcome } = await spikes.end(
            run,
            key,
            params.spike,
            judgement,
          );
          return toolResult(
            {
              objective: key,
              status: "ended",
              spike: spike.id,
              judgement: spike.judgement,
              ...(spike.ref
                ? {
                    ref:
                      outcome.unsaved || spike.refEarlier
                        ? `${spike.ref} holds an earlier state of its code: the latest could not be saved`
                        : spike.ref,
                  }
                : {}),
              ...(outcome.problem
                ? {
                    worktree: `Kept (${outcome.problem}): ${spike.worktree}. Tell the user`,
                  }
                : {}),
              next: "Write what they approved into the requirements and the design, and what they rejected and why into decisions; the design points and decisions name this spike in `evidence`",
            },
            `${spike.id} judged`,
          );
        }
        const { spike, row } =
          params.spike === undefined
            ? await spikes.start(run, key, {
                question: question as string,
                ...box,
                ...(judge ? { judge: true } : {}),
              })
            : await spikes.continue(run, key, params.spike, {
                feedback: feedback as string,
                ...box,
              });
        sayBeside(ctx);
        indicateSpikes(ctx);
        // The row names the spike's model, not the session's.
        const model = row.model ?? sessionModel(ctx);
        if (model !== undefined) workers.get(id)?.(canonicalModel(model));
        const runs = spike.runs && runsOn(spike.runs);
        return toolResult(
          {
            objective: key,
            status: params.spike === undefined ? "started" : "continued",
            spike: spike.id,
            minutes: spike.minutes,
            commit: spike.commit,
            ...(runs ? { runs } : {}),
            ...(spike.judge
              ? {
                  next: "A message brings the findings when its agent has answered. It then waits for the user's judgement",
                }
              : {}),
          },
          `${spike.id} ${params.spike === undefined ? "started" : "goes on"} · ${params.feedback ?? spike.question} · ${spike.minutes} min${runs ? ` · ${runs}` : ""}`,
        );
      },
    }),
  );
  pi.registerTool(
    objTool({
      name: "obj_interview",
      description:
        "Start a spec interview of the loaded objective (pass `objective`, its key): returns the interview's instructions with the spec as it stands, for the whole spec or one `section` (outcome, requirements, non-goals, constraints, design, decisions, or a design point's G<n>). Refused while a phase is being built and before an outcome is written. It writes nothing: answers go through obj_update and obj_decide.",
      parameters: Type.Object(
        {
          objective: objectiveKeySchema,
          section: Type.Optional(Type.String({ minLength: 1 })),
        },
        { additionalProperties: false },
      ),
      execute: async (_id, params, _signal, _update, _ctx, repo) => {
        const key = requireObjective(repo, params.objective);
        const brief = interviewBrief(repo, key, params.section);
        return {
          content: [{ type: "text" as const, text: interviewMessage(brief) }],
          details: {
            summary: `Interview · ${brief.section === "all" ? "the whole spec" : brief.section}`,
          },
        };
      },
    }),
  );
  pi.registerTool(
    objTool({
      name: "obj_context",
      free: () => true,
      description:
        "Reload the loaded objective (digest, state, records, research), model defaults and the default base. Does not load an objective or start planning or execution. `objective`, the slug or key of another one, reads where that one stands instead (`/obj status <slug>`); it changes nothing here.",
      parameters: Type.Object(
        { objective: Type.Optional(Type.String({ minLength: 1 })) },
        { additionalProperties: false },
      ),
      execute: async (
        _id,
        { objective: named },
        _signal,
        _update,
        ctx,
        repo,
      ) => {
        if (named !== undefined && named !== loadedObjective(repo)) {
          const found = findObjective(repo, named);
          if (!found) throw new Error(`No objective is called "${named}"`);
          const { key, title } = found;
          return toolResult(
            { objective: key, status: await obj.standing(repo, key) },
            `Read ${title}`,
          );
        }
        return toolResult(
          await objectiveContext(ctx, repo),
          "Context refreshed",
        );
      },
    }),
  );
  pi.registerTool(
    objTool({
      name: "obj_research",
      description:
        "Research the loaded objective (pass `objective`, its key) in an isolated snapshot of its base commit, once, before discussing; it then reports the objective worktree's provisioning. Failure is disclosed and saved. `model`, `harness` and `thinking` are for its agent, only as the user named them.",
      parameters: Type.Object(
        { objective: objectiveKeySchema, ...namedParameters },
        { additionalProperties: false },
      ),
      execute: async (id, params, signal, _update, ctx, repo) => {
        const { objective: loaded, ...named } = params;
        const key = requireObjective(repo, loaded);
        let researches = false;
        const { research, restored } = await researchObjective(
          snapshotAgent(ctx, repo, signal, id),
          key,
          () => {
            researches = true;
            ctx.ui.setStatus("research", RESEARCHING_INDICATOR);
          },
          named,
        ).finally(() => {
          // A session that ended has no footer left: the next one starts clean.
          if (researches && !ended) ctx.ui.setStatus("research", undefined);
        });
        const objective = loadObjective(repo, key);
        // Provisioning ran beside research; its outcome is mentioned once.
        const [worktree, readiness] = await Promise.all([
          provisioningWarning(repo, key),
          readinessSummary(pi, repo.root, objective.base.ref),
        ]);
        return toolResult(
          {
            objective: key,
            research,
            restored,
            provisioning: { worktree, readiness },
          },
          research.status === "completed"
            ? researched(research.detail)
            : "Research failed · it goes on from the idea",
          { look: research.status !== "completed" },
        );
      },
    }),
  );
  pi.registerTool(
    objTool({
      name: "obj_update",
      free: ({ write }) => write === undefined,
      description:
        "Read the loaded objective's digest or one section (objective, decisions, phases, report, research, investigations, spikes), and write its title, outcome, requirements, non-goals, constraints or design as the discussion settles them. Each field written replaces the stored one, lists whole: keep ids, omit the id of a new requirement, constraint or design point, and pass in `revisions` what the read of the list returned for it (`read: objective`, obj_context, or the write before). A design point may name in `evidence` the spikes (S<n>) it rests on. Pass `objective`, the loaded objective's key.",
      parameters: objectiveParameters,
      // Two writes of one reply never run side by side.
      executionMode: "sequential",
      execute: async (_id, params, _signal, _update, _ctx, repo) => {
        const key = requireObjective(repo, params.objective);
        const { write } = params;
        // Read under the same lock, so the row tells this write's changes only.
        const written =
          write &&
          withRecords(repo, key, () => {
            const prior = loadObjective(repo, key);
            const saved = writeObjective(repo, key, write, params.revisions);
            return {
              saved,
              changes: objectiveChanges(prior, saved),
              assigned: assignedIds(prior, saved),
            };
          });
        // Of the lists written only: the digest does not show the others.
        // With the ids this write gave, which the next one has to keep.
        const revisions = written && {
          revisions: listRevisions(written.saved, write),
          ...(Object.keys(written.assigned).length
            ? { assigned: written.assigned }
            : {}),
        };
        const section = params.read ?? "digest";
        if (section === "digest") {
          const { state, digest } = await objectiveDigest(pi, repo, key, true);
          return toolResult(
            { objective: key, state, digest, ...revisions },
            written ? written.changes : digest.split("\n")[0],
          );
        }
        const read = readSection(repo, key, section);
        return toolResult(
          {
            objective: key,
            [section]: read,
            ...(section === "objective"
              ? { revisions: listRevisions(read as Objective) }
              : revisions),
          },
          written ? written.changes : `Objective · ${section}`,
        );
      },
    }),
  );
  pi.registerTool(
    objTool({
      name: "obj_decide",
      description:
        "Add a decision to the loaded objective (no id: the next D<n>, with its question) or update one (its id). state: open for a question raised, decided (with the decision) for one settled, deferred for one set aside. `evidence` names the spikes (S<n>) the decision rests on. Pass `objective`, the loaded objective's key.",
      parameters: decideParameters,
      executionMode: "sequential",
      execute: async (_id, params, _signal, _update, _ctx, repo) => {
        const { objective, ...input } = params;
        const key = requireObjective(repo, objective);
        const decision = decide(repo, key, input);
        return toolResult({ objective: key, decision }, decisionRow(decision));
      },
    }),
  );
  /** What a tool answers with that recorded the user's approval in advance while it plans. */
  const aheadResult = (repo: Repository, key: string) => {
    // What stands, which another call of the same message changed nothing of.
    const limits = approvedAhead(repo, key)?.limits ?? [];
    return toolResult(
      {
        objective: key,
        status: "approved in advance",
        ...(limits.length ? { until: limitSays(limits) } : {}),
        next: "Nothing is built yet: the plan is posted when it is ready, and installed and built at once, without another word of theirs. Say that in a line, and wait. obj_stop with `approval` takes it back, when they say so",
      },
      `Approved in advance · the plan is built as soon as it is ready${upTo(limits)}`,
    );
  };
  pi.registerTool(
    objTool({
      name: "obj_plan",
      executionMode: "sequential",
      description:
        "Run the loaded objective's planning gate: the planner writes phases with dependencies, files and acceptance from the objective branch's tip, which it only reads, validation refusals go back to it once, the plan review gets one final revision for critical or high findings, and the plan is posted in the chat, where it waits for the user's approval: once they clearly say to build it, obj_start is the route, not this tool. Returns at launch. The conversation goes on meanwhile, but a change to the objective or its decisions puts the plan out of date. Call it when the user says go while no plan is installed and none waits and no decision is open, or wants the plan that waits, or the installed one, changed: then `feedback` is what they want changed, in their words, also while it plans already: that pass is given up, and a new one plans with it. Without `feedback` a plan that waits and still holds is shown again as it is. `build: true` is the user's approval in advance: only when they said that the plan is to be built once it is ready (\"plan it and build it\"), and never for a request to plan alone; the plan is then posted, installed and built without another word of theirs, up to `until` when they named a phase to stop after. When they say so while it plans already, obj_start records it. While a spike is theirs to judge it is refused, unless they said to go ahead without that: `endSpikes: true` ends each first, running or waiting, and keeps its code and findings for the planner. Pass `objective`, the loaded objective's key.",
      parameters: Type.Object(
        {
          objective: objectiveKeySchema,
          feedback: Type.Optional(Type.String({ minLength: 1 })),
          build: Type.Optional(Type.Literal(true)),
          until: Type.Optional(phaseId),
          endSpikes: Type.Optional(Type.Literal(true)),
        },
        { additionalProperties: false },
      ),
      execute: async (id, params, _signal, _update, ctx, repo) => {
        requireUI(ctx);
        const key = requireObjective(repo, params.objective);
        const { feedback, build, until, endSpikes } = params;
        if (until !== undefined && !build)
          throw new Error(
            "`until` says where the build stops: pass it with `build`, when the user approved the plan in advance",
          );
        if (endSpikes && !userBehind())
          throw refusal(refusals.spikeStopNotAsked);
        if (feedback !== undefined && !userBehind())
          throw refusal(refusals.feedbackNotAsked);
        // One that is made now is not the plan they want then.
        const replaces =
          passes.active.has(key) &&
          (feedback !== undefined ||
            (endSpikes === true && unjudged(repo, key).length > 0));
        // Before anything that may fail: the plan it is about is built no more.
        if (feedback !== undefined && !loops.active.has(key))
          wantChanged(repo, key, feedback);
        // A build that runs is not what they approve, and nothing is planned beside it.
        if (build && !loops.active.has(key) && !loops.starting.has(key)) {
          if (!userBehind()) throw refusal(refusals.aheadNotAsked);
          const words = userOrder();
          if (words === undefined) throw refusal(refusals.discussed);
          approveAhead(repo, key, {
            words,
            ...theirs(repo, key),
            ...(until === undefined ? {} : { until }),
          });
          // Planned already: that plan is the one they mean.
          if (passes.active.has(key) && !replaces)
            return aheadResult(repo, key);
        }
        // The row names the planner's model, not the session's.
        const model =
          resolveModels(ctx, repo).models.spec.model ?? sessionModel(ctx);
        const ended: string[] = [];
        const outcome = await planBeside(ctx, repo, key, {
          replaces,
          ...(endSpikes ? { endSpikes: (told) => ended.push(told) } : {}),
        }).catch((error) => {
          const why = [errorMessage(error).replace(/\.$/, ""), ...ended].join(
            ". ",
          );
          throw new Error(
            build && approvedAhead(repo, key)
              ? `${why.replace(/\.$/, "")}${advice.aheadKept}`
              : why,
          );
        });
        const spikesEnded = ended.length ? { spikesEnded: ended } : {};
        if (outcome?.status === "built")
          return toolResult(
            {
              objective: key,
              status: "started",
              approved: outcome.proposal,
              phases: outcome.loop.phases,
              ...spikesEnded,
            },
            `Plan ${outcome.proposal} approved · Build started`,
          );
        if (outcome) {
          const again = outcome.status === "presented";
          return toolResult(
            {
              objective: key,
              status: again ? "shown again" : outcome.status,
              ...spikesEnded,
              next: planningTold(
                outcome,
                "",
                approvedAhead(repo, key) !== undefined,
              ),
            },
            again
              ? `Plan ${outcome.proposal} shown again · it waits for your answer`
              : `Nothing planned · ${outcome.status}`,
          );
        }
        if (model !== undefined) workers.get(id)?.(canonicalModel(model));
        return toolResult(
          {
            objective: key,
            status: "started",
            ...spikesEnded,
            next: approvedAhead(repo, key)
              ? "The plan is posted in the chat when it is ready, and installed and built at once, on the approval the user gave in advance; when there is none, a message says why. Say that in a line, and wait: do not call this again"
              : "The plan is posted in the chat when it is ready, and the user answers it there; when there is none, a message says why. Say in a line that it plans, and wait: do not call this again",
          },
          `Planning started${approvedAhead(repo, key) ? " · it is built as soon as it is ready" : ""}`,
        );
      },
    }),
  );
  pi.registerTool(
    objTool({
      name: "obj_start",
      executionMode: "sequential",
      description:
        'Start or resume the build of the loaded objective, as soon as the user asks for it and without confirming; refused in a turn that did not come from them. While a plan waits in the chat for the user, this is their approval of it: call it when their message clearly says to build that plan, and it installs the plan and builds it. You judge their words: "build it", "go ahead with the plan" order it; a yes to something else, a question about the plan or a yes with a condition does not. The answer says when they may not have had the plan on their screen: say then which plan is built. While the objective is planned, it is their approval in advance: call it when they say that the plan is to be built once it is ready, and it is, without another word of theirs. Optional until stops after a named phase. While a build runs, this moves where it stops, as the user says it now: to the phase in until, nearer or further, or without one to the end of the plan. Optional phase adds one requested ad hoc phase, which names in design the design points it realizes ([] for none); the build then ends with that phase, unless until names a later phase to go on to; refused while a phase is active. An ad hoc phase without until builds alone and approves nothing. It plans nothing: without a plan, installed or waiting, it is refused, and obj_plan comes first. Final acceptance covers the full delivery. A blocked phase resumes after its answer if scope is unchanged, and phases that do not depend on it are built meanwhile.',
      parameters: Type.Object(
        {
          objective: objectiveKeySchema,
          until: Type.Optional(phaseId),
          phase: Type.Optional(adHocSchema),
        },
        { additionalProperties: false },
      ),
      execute: async (_id, params, _signal, _update, ctx, repo) => {
        if (!userBehind()) throw refusal(refusals.notAsked);
        requireUI(ctx);
        const key = requireObjective(repo, params.objective);
        const words = userOrder();
        const { until, phase } = params;
        const order = {
          ...theirs(repo, key),
          ...(until === undefined ? {} : { until }),
        };
        if (passes.active.has(key)) {
          if (phase) throw refusal(refusals.planning);
          if (words === undefined) throw refusal(refusals.discussed);
          approveAhead(repo, key, { words, ...order });
          return aheadResult(repo, key);
        }
        const running = phase ? undefined : loops.active.get(key);
        if (running) {
          const ends = moveLimit(repo, key, running, order);
          return toolResult(
            {
              objective: key,
              status: "runs already, and goes on up to there now",
              until: ends ?? "the end of the plan",
              phases: running.phases,
            },
            movedSays(ends),
          );
        }
        // An ad-hoc phase alone builds itself, whatever plan waits.
        const waits = !phase || until ? planWaits(repo, key) : undefined;
        // With `until` an ad-hoc phase goes on into the installed plan.
        if (waits !== undefined && phase) throw refusal(refusals.planWaits);
        if (waits !== undefined && words === undefined)
          throw refusal(refusals.discussed);
        // What they said or stopped since is their last word, not what they asked before.
        assertHolds(repo, key, order, true);
        const unseen =
          waits !== undefined && userSaw()?.question !== waits.question;
        const loop =
          waits !== undefined && words !== undefined
            ? await approve(ctx, repo, key, {
                question: waits.question,
                words,
                ...order,
              }).catch((error) => {
                throw error instanceof Outdated
                  ? new Error(`${error.message}${advice.planAgain}`)
                  : error;
              })
            : await startBuild(
                ctx,
                repo,
                key,
                order,
                phase ? { adHoc: phase } : { resume: true },
              ).catch((error) => {
                throw error instanceof NeedsPlan
                  ? new Error(`${error.why}${advice.planAgain}`)
                  : error;
              });
        const built = `Build started · ${loop.phases.join(", ") || "final acceptance"}`;
        const result = toolResult(
          {
            objective: key,
            status: "started",
            ...(waits !== undefined ? { approved: waits.proposal } : {}),
            ...(unseen
              ? {
                  unseen: true,
                  next: `Plan ${waits?.proposal} may not have been on their screen when they wrote: say in a line which plan is built, and that /obj stop now ends it`,
                }
              : {}),
            phases: loop.phases,
            adHoc: loop.adHoc?.id ?? null,
          },
          waits !== undefined
            ? `Plan ${waits.proposal} approved · it may not have been on your screen · ${built}`
            : built,
        );
        // The plan's row, `Building plan N`, said an approval already.
        return waits === undefined || unseen
          ? result
          : { ...result, details: { ...result.details, told: true } };
      },
    }),
  );
  pi.registerTool(
    objTool({
      name: "obj_settle",
      executionMode: "sequential",
      description:
        "Decide what a running build waits for (`toDecide` in obj_context, by its id), once: one of its `options`, with the `finding` it is about where the option `needs` one, or an `answer` in words when it has no options. Say why in `reason`, and in `behavior` whether the product then behaves differently from what the spec or the approved plan lead the user to expect. You decide as the user would; they are told, and may change it later. What is not among the options cannot be granted.",
      parameters: Type.Object(
        {
          objective: objectiveKeySchema,
          id: Type.String(),
          option: Type.Optional(Type.String()),
          answer: Type.Optional(Type.String({ maxLength: 4000 })),
          finding: Type.Optional(Type.String()),
          reason: Type.String({ minLength: 1, maxLength: 1000 }),
          behavior: Type.Boolean({
            description:
              "True only where the product then behaves differently from what the spec or the approved plan lead the user to expect. False for whatever leaves it as it was: not fixing something, one more round of fixes, a check passed over.",
          }),
        },
        { additionalProperties: false },
      ),
      execute: async (
        _id,
        { objective, id, ...choice },
        _signal,
        _update,
        _ctx,
        repo,
      ) => {
        const key = requireObjective(repo, objective);
        await decisions.settle(key, id, choice);
        return {
          ...toolResult(
            { status: "decided", next: "The build goes on. End your turn" },
            "Decided for the build",
          ),
          // Nobody waits for a reply to a turn that only decided.
          terminate: !userBehind(),
        };
      },
    }),
  );
  /** What ran as the model was last asked for a reply: all it can mean. */
  let known: Set<unknown> | undefined;
  pi.on("turn_start", () => {
    results.begun();
    known = new Set([
      ...[...loops.active.values()].map(({ asked }) => asked),
      ...loops.starting.values(),
      ...passes.active.values(),
      ...investigations.active.keys(),
    ]);
  });
  /** Refuses to stop `one` when it began since. */
  const assertKnown = (one: unknown, what: string) => {
    if (known && !known.has(one))
      throw new Error(
        `${refusals.stopMeantOver.model}, and ${what} started since. Leave it alone unless the user asks to stop that one.`,
      );
  };
  pi.registerTool(
    objTool({
      name: "obj_stop",
      executionMode: "sequential",
      free: () => true,
      description:
        "Stop the running build of the loaded objective after the current phase, after a named phase, or now, which only the user may ask for. While a build runs it takes one of these: when the user did not say which, ask them in the chat first. Without a build it stops the planning or, without one, the investigations that run: at once, and only when the user asks for it. Stopping the planning also takes back an approval they gave in advance. `approval: true` takes that back alone and stops nothing: call it when the user says that they want to see the plan first after all.",
      parameters: Type.Object(
        {
          objective: objectiveKeySchema,
          mode: Type.Optional(
            Type.Union([Type.Literal("now"), Type.Literal("after")]),
          ),
          after: Type.Optional(phaseId),
          approval: Type.Optional(Type.Literal(true)),
        },
        { additionalProperties: false },
      ),
      execute: async (_id, params, _signal, _update, ctx, repo) => {
        const key = requireObjective(repo, params.objective);
        if (params.approval) {
          if (params.mode || params.after)
            throw new Error(
              "`approval` stops nothing: pass it without `mode` and `after`",
            );
          if (!userBehind()) throw refusal(refusals.aheadNotWithdrawn);
          // Another session's is its own to take back.
          if (!answering.has(key)) owner.claim(repo, key);
          const { stopped, what, row } = await halt(ctx, repo, key, {
            approval: true,
            message: userMessage(),
          });
          return toolResult(
            {
              objective: key,
              status: stopped ? "taken back" : "none stood",
              what,
            },
            row,
          );
        }
        const loop = loops.active.get(key);
        if (loop) assertKnown(loop.asked, "another build");
        if (loop && params.mode === "now" && !userBehind())
          throw refusal(refusals.stopNowNotAsked);
        const starting = loops.starting.get(key);
        const pass = passes.active.get(key);
        const investigating = investigations.of(key);
        if (
          !loop &&
          (params.after || params.mode === "after") &&
          (starting || pass || investigating.length)
        )
          throw new Error(
            `${refusals.nothingToStopAfter.model}, and ${starting ? "this one is only starting" : `now there is only ${pass ? "the planning" : "an investigation"}`}. Stop that at once if the user asks for it.`,
          );
        if (!loop && (starting || pass || investigating.length)) {
          if (starting) assertKnown(starting, "another build");
          else if (pass) assertKnown(pass, "a planning pass");
          else
            for (const one of investigating)
              assertKnown(one, "another investigation");
          if (!userBehind())
            throw refusal(
              starting
                ? refusals.stopStartNotAsked
                : pass
                  ? refusals.stopPlanningNotAsked
                  : refusals.stopInvestigationNotAsked,
            );
          const { what, row } = stopBeside(
            repo,
            key,
            userMessage(),
            (one) => !known || known.has(one),
          );
          return toolResult({ objective: key, status: "stopped", what }, row);
        }
        if (!loop) {
          // Another session's is its own to stop.
          const elsewhere = ownedElsewhere(repo, key);
          if (elsewhere) throw new Error(elsewhere);
          // What they ordered may still be on its way here.
          if (userBehind()) {
            const { what, row, stopped } = stopBeside(repo, key, userMessage());
            if (stopped)
              return toolResult(
                { objective: key, status: "stopped", what },
                row,
              );
          }
          const plan = loadPlan(repo, key);
          const message = notRunning(plan);
          return toolResult(
            { objective: key, status: "not-running", message },
            message,
          );
        }
        const { mode = params.after ? "after" : undefined, after } = params;
        if (!mode) {
          const phase = loop.current();
          // The user's row has `refusals.stopUnsaid.user`, by how this begins.
          throw new Error(
            `${refusals.stopUnsaid.model} ${
              phase
                ? `It works on ${phase}: after: ${phase} stops it once that phase is committed, mode now at its next checkpoint, and the phase stays active.`
                : loop.accepting()
                  ? "It runs final acceptance, at no phase: mode after lets that finish and records what it finds, mode now ends it at once with no verdict recorded, and the next build goes on after the checks that had finished."
                  : "It is between two phases: mode after and mode now both stop it before the next one begins."
            }`,
          );
        }
        // Read before the stop, which may end it.
        const accepting = loop.accepting();
        const at = loop.current();
        loop.stop(mode, after);
        // Of the model's own accord it takes back nothing of theirs.
        const { failed } = userBehind()
          ? takeBack(
              repo,
              key,
              userMessage(),
              mode === "after" ? (after ?? at) : undefined,
            )
          : {};
        return toolResult(
          {
            objective: key,
            status: "stopping",
            mode,
            ...(after ? { after } : {}),
            ...(failed ? { failed } : {}),
          },
          mode === "now"
            ? "Build stopping at its next checkpoint"
            : `Build stops after ${after ?? loop.current() ?? (accepting ? "final acceptance, whose result is recorded" : "what it is at; no further phase begins")}`,
        );
      },
    }),
  );
  pi.registerTool(
    objTool({
      name: "obj_archive",
      executionMode: "sequential",
      description:
        "Archive the loaded objective when the user asks for that, without confirming, as `/obj archive` does: its worktree and branch are removed, and one that has not landed is set aside, its commits kept and its uncommitted changes committed first. It checks now whether that can be done, and is done once your reply is over, which ends this conversation. Refused in a turn that did not come from the user, and while a build or the planning runs or a spike waits for their judgement: stop or end any of that first only when the user says so. Pass `objective`, the loaded objective's key.",
      parameters: Type.Object(
        { objective: objectiveKeySchema },
        { additionalProperties: false },
      ),
      execute: async (_id, params, signal, _update, ctx, repo) => {
        if (!userBehind()) throw refusal(refusals.archiveNotAsked);
        const key = requireObjective(repo, params.objective);
        // A hosted session is in the worktree, and its hub, which archives, is not.
        const { landed, objective, tip } = await obj.inspect(
          repo,
          key,
          hostedObjective(pi) === undefined ? ctx.cwd : repo.root,
        );
        signal?.throwIfAborted();
        // They may have gone on while git was asked.
        if (!userBehind()) throw refusal(refusals.archiveNotAsked);
        toArchive = { key, asked: userAsked() };
        return toolResult(
          {
            objective: key,
            status: "archived once your reply is over",
            as: landed ? "landed" : "set aside: it has not landed",
            next: `Nothing is archived yet, and a notice says it once it is. Say in one line that it is archived as soon as this reply ends, ${
              tip === undefined
                ? "and that it has no branch, so no commit is kept"
                : `and that /obj archive --undo ${objective.slug} brings it back`
            }, and end your turn: start nothing more. If the user writes before that, it is not archived; call this again only if they still want it`,
          },
          "Archived once this reply is over",
        );
      },
    }),
  );
  /**
   * The rest of an objective session's start, once it owns its objective: a
   * worktree whose setup never ended is set up, while the session can already
   * be used, and then the hub is told that it is ready.
   */
  const settleIn = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
  ) => {
    if (provisioningOutcome(repo, key) === undefined) {
      provision(repo, loadObjective(repo, key));
      announce(ctx, { state: "provisioning" });
    }
    const warning = await provisioningWarning(repo, key);
    // For the room: what ran here said it; of an earlier run only that it failed.
    const name = path.basename(loadObjective(repo, key).worktree);
    const says =
      setupSaid.get(key) ??
      (warning
        ? inRoom(
            provisioningOutcome(repo, key) === undefined
              ? setupCutOff(name)
              : setupFailedBefore(name),
          )
        : undefined);
    if (!ended)
      announce(ctx, {
        state: "ready",
        ...(warning ? { warning } : {}),
        ...(says ? { says } : {}),
      });
  };
  /** The objective the session began with, until its context is in the conversation. */
  let startsWith: { key: string; title: string } | undefined;
  pi.on("message_start", ({ message }) => {
    if (
      startsWith &&
      message.role === "custom" &&
      message.customType === "orca:context" &&
      (message.details as ContextDetails | undefined)?.summary ===
        `Loaded · ${startsWith.title}`
    )
      startsWith = undefined;
  });
  // Made as the run begins, and not as the session does: what a note told of
  // the objective meanwhile is in it, and nothing older comes after that.
  pi.on("before_agent_start", async (_event, ctx) => {
    if (!startsWith || !currentRepo) return;
    const { key, title } = startsWith;
    if (ended || loadedObjective(currentRepo) !== key) {
      startsWith = undefined;
      return;
    }
    try {
      return {
        message: await contextMessage(
          ctx,
          currentRepo,
          "This session is in the objective's worktree, so the objective is loaded. Continue where it stands; loading does not authorize planning or execution.",
          `Loaded · ${title}`,
        ),
      };
    } catch (error) {
      tell(ctx, `Orca context unavailable: ${errorMessage(error)}`, "warning");
    }
  });
  pi.on("session_start", async (event, ctx) => {
    const hosted = hostedObjective(pi);
    if (hosted !== undefined) surviveClosedOutput();
    // Pi ends once every extension has started, and would still run what it
    // was sent meanwhile.
    const failed = (reason: string) => {
      if (hosted === undefined) return;
      announce(ctx, { state: "failed", reason });
      if (ctx.mode === "rpc") process.stdin.destroy();
      ctx.shutdown();
    };
    if (refreshTimer) clearInterval(refreshTimer);
    ended = false;
    stopped = undefined;
    // What ends an objective's session is its hub, which is who quits.
    if (hostedObjective(pi) !== undefined) servesClient();
    quitOver();
    listenQuit();
    besideSaid = "[]";
    currentRepo = undefined;
    currentCtx = ctx;
    // Selection lives as long as this session instance: nothing is restored.
    clearSelection();
    resetObjectives();
    ctx.ui.setStatus("orca", undefined);
    ctx.ui.setStatus("question", undefined);
    // Whatever ran beside the last session's conversation ended with it.
    for (const status of ["research", "spikes", "investigations"])
      ctx.ui.setStatus(status, undefined);
    spikesSaid = undefined;
    // A hub's prompts were sent with what it says they were (`HubRequest`),
    // never with what this chat shows as they arrive.
    showQuestion(
      () => (hosted === undefined ? askedHere()?.id : undefined),
      // What the repository asks is asked in the user's own chat alone.
      hosted === undefined,
      position,
    );
    // The draft of a pull request that this chat still shows waits again.
    restoreDraft(pi, ctx);
    if (ctx.mode === "tui") {
      // The plan and the spec of the objective loaded here, beside this chat.
      presentInHub(
        objectivePresents(() => {
          const key = loadedKey();
          return currentRepo && key
            ? { repo: currentRepo, key, asked: askedHere()?.id }
            : undefined;
        }),
      );
      // Before anything of the host is used: after an update it is another's.
      // Saying so adds an entry, so where the conversation ended is read first.
      const leaf = ctx.sessionManager.getLeafId();
      const stale = await tellStaleHost(pi);
      // After a reload that asked git, and the session may be over by now.
      if (ended) return;
      // What another conversation asked for is no news to this one. A worktree
      // switch resumes a copy of the one it leaves, which ends where that did.
      const host = objectiveHost();
      const goesOn =
        event?.reason === "reload" ||
        (event?.reason === "resume" &&
          host.left !== null &&
          leaf === host.left);
      if (!goesOn) host.forget();
      visits?.close();
      visits = new Visits({
        ctx,
        host: objectiveHost(),
        obj: (args) => void run(obj, args),
        archive: (repo, key, signal) =>
          obj.archive(ctx, repo, key, signal).then(
            () => true,
            (error) => {
              // Taken back: nobody waits for it any more.
              if (!signal.aborted) tell(ctx, errorMessage(error), "error");
              return false;
            },
          ),
        orca: (args) => void run(orca, args),
        health: (args) => void run(healthCommand, args),
        repo: () => currentRepo,
        completeObj: obj.getArgumentCompletions,
        completeOrca: orca.getArgumentCompletions,
        completeHealth: healthCommand.getArgumentCompletions,
        launch: deps.sessions,
      });
      visits.resume();
      // The room a reload came back to covers the chat: it is said there too.
      if (stale) currentRoom()?.say("warning", stale, true);
    }
    try {
      const repo = await getRepo(ctx);
      let unavailable = false;
      const tick = () => {
        try {
          owner.settle();
          sayBeside(ctx);
          indicateSpikes(ctx);
          refreshObjectives(repo);
          // A spec that was written since shows within the second.
          viewerChanged();
          if (unavailable) ctx.ui.setStatus("orca", undefined);
          unavailable = false;
        } catch {
          unavailable = true;
          ctx.ui.setStatus("orca", "! orca state unavailable");
        }
      };
      // The timer comes first, so a storage root unreadable at startup
      // recovers on its own once it reads again.
      refreshTimer = setInterval(tick, 1000);
      refreshTimer.unref();
      tick();
      // What the doctor asked and nobody answered still waits, over sessions.
      if (hosted === undefined)
        await askDoctorAgain(ctx, { pi, live: assertLive }, repo).catch(
          (error) => tell(ctx, errorMessage(error), "warning"),
        );
      if (ended) return;
      // A session in an objective's worktree works on that objective: it is
      // loaded, and its context rides along with the next message.
      const key = objectiveAtPath(repo, ctx.cwd);
      if (hosted !== undefined && key !== hosted) {
        failed(`${ctx.cwd} is not the worktree of objective ${hosted}`);
        return;
      }
      if (key) {
        const readOnly = load(repo, key);
        if (readOnly !== undefined) {
          ctx.ui.notify(readOnly, "warning");
          if (hosted !== undefined) {
            failed(readOnly);
            return;
          }
        }
        const { title, branch } = loadObjective(repo, key);
        // The records say whether it was researched: an empty chat may be a
        // new one, or the one of a hub that created it and never got so far.
        firstTurn = undefined;
        if (beginsObjective(pi, ctx) && loadResearch(repo, key) === undefined) {
          const due = { key };
          firstTurn = due;
          begin = () =>
            loadContext(
              ctx,
              repo,
              "New objective: call obj_research with its key, then discuss it in this conversation.",
              true,
              {
                summary: `Created · ${hosted === undefined ? title : "from the hub"}`,
                more: branch,
              },
            )
              .catch((error) => tell(ctx, errorMessage(error), "error"))
              .finally(() => {
                if (firstTurn !== due) return;
                firstTurn = undefined;
                // Once the turn has begun, which the hub hears of first.
                sayBesideSoon(ctx);
              });
        } else startsWith = { key, title };
        if (hosted !== undefined) {
          const { owner: lease } = probeOwnership(sessionLock(repo, key));
          announce(ctx, { state: "owned", token: lease?.token ?? "" });
          // It begins with that: what was asked as the objective was loaded,
          // and the first turn that is due.
          sayAsked(ctx);
          sayBeside(ctx);
          settleIn(ctx, repo, key).catch((error) => {
            if (!ended) failed(errorMessage(error));
          });
        }
      } else await oversee(ctx, repo);
    } catch (error) {
      failed(errorMessage(error));
      // Only that a layout can be made there: `/git worktree init`. Once this
      // checkout is one, by the tool or the command, the session oversees it.
      if (error instanceof NoLayout && hosted === undefined && !ended) {
        pi.registerTool(worktreeTool(pi));
        const off = worktrees.subscribe(() => {
          off();
          getRepo(ctx)
            .then((repo) => oversee(ctx, repo))
            .catch((error) => tell(ctx, errorMessage(error), "warning"));
        });
      }
      // An ordinary checkout is simply not Orca's place; say nothing there.
      if (error instanceof NotBareLayout) return;
      ctx.ui.notify(`Orca context unavailable: ${errorMessage(error)}`, "info");
    }
  });
  /**
   * Makes this session the hub of `repo`. Only where it can be one: an
   * objective's own conversation has its own tools, and where no session can
   * run there is nothing to oversee.
   */
  const oversee = async (ctx: ExtensionContext, repo: Repository) => {
    if (!visits || (await liesIn(pi, repo, deps.sessions?.entry)) || ended)
      return;
    asHub = registerHub(pi, repo, ctx.cwd, {
      owner,
      created: (repo, key) => objectiveHost().created(repo, key),
      run: (repo, key) => {
        assertLive();
        if (!visits) throw new Error("This session has ended");
        return visits.run(repo, key);
      },
      actions: obj,
      theirs,
      halt: (repo, key, what) => halt(ctx, repo, key, what),
    });
  };
  let stopped: Promise<void> | undefined;
  /** Ends what this session runs, once: a quit asks before Pi does. */
  const stop = () => {
    stopped ??= stopNow();
    return stopped;
  };
  const stopNow = async () => {
    ended = true;
    unhearDrafts();
    showQuestion(undefined);
    presentInHub(undefined);
    results.clear();
    if (refreshTimer) clearInterval(refreshTimer);
    try {
      // First, so each records why it ended before its scope is cancelled.
      const spiked = spikes.stopAll("Its session ended before it did");
      const investigated = investigations.stopAll();
      const planned = passes.stopAll();
      for (const scope of researchScopes) scope.cancel();
      await loops.stopAll();
      // An approval is taken to its end: the next session finds what came of it.
      await Promise.all([...answering.values()].map(({ done }) => done));
      await spiked;
      await investigated;
      await planned;
      await Promise.all([...researchScopes].map((scope) => scope.drain()));
    } finally {
      // What has not drained, or waits for an answer, keeps its lease.
      owner.settle();
    }
  };
  /** How long the sessions' end is waited for beyond their limit, while quitting. */
  const REAPED_MS = 200;
  /**
   * The process quits: everything of this session is stopped now, and the
   * objective sessions with it, which end what they run themselves. Whoever
   * waits for either waits no longer than a quit allows.
   */
  const quit = () => {
    const sessions = objectiveHost().stopAll(QUIT_SESSION_MS);
    // Nobody may wait for them: neither then ends this process by failing.
    sessions.catch(() => {});
    stop().catch(() => {});
    return Promise.all([
      quitWait(stop()),
      quitWait(sessions, QUIT_SESSION_MS + REAPED_MS),
    ]);
  };
  let unlistenQuit: (() => void) | undefined;
  /** Has a quit stop this session at once; set as it starts. */
  const listenQuit = () => {
    unlistenQuit?.();
    unlistenQuit = onQuit(() => void quit().catch(() => {}));
  };
  // A loop executes inside this session instance, so a switch, fork,
  // /new or /resume would kill it. Refuse those while one executes; /reload
  // and quitting cannot be refused and still stop it in shutdown.
  // An objective session stays on the file and in the worktree it was
  // launched with, so none of them is for it, a worktree switch included:
  // another conversation of its objective is another session, which its hub
  // launches (`ObjectiveHost.renew`).
  /** "the planning of Two files", for what `beside` lists. */
  const ofTitle = ({ key, what }: { key: string; what: string }) => {
    try {
      return `${what} of ${loadObjective(currentRepo as Repository, key).title}`;
    } catch {
      return `${what} of ${key}`;
    }
  };
  const guard = (_event: unknown, ctx: ExtensionContext) => {
    if (hostedObjective(pi) !== undefined) {
      ctx.ui.notify(HOSTED_REFUSAL, "warning");
      return { cancel: true };
    }
    const running = [
      ...[...loops.active.values()].map(({ title }) => `the build of ${title}`),
      ...beside().map(ofTitle),
    ];
    if (!running.length) return;
    ctx.ui.notify(
      `That would stop ${running.join(", ")}. Wait until it is over, or stop it first with /obj stop${spikes.active.size ? " or /obj spike stop <S<n>>" : ""}.`,
      "warning",
    );
    return { cancel: true };
  };
  pi.on("session_before_switch", guard);
  pi.on("session_before_fork", guard);
  // The question may be in the conversation no more: no message is sent
  // with it until it is seen to be there, or put there again (`askPlan`),
  // after the planning if that goes on. So it is withdrawn first, by the key
  // alone: where what waits cannot be read, or the objective is another
  // session's to write, nothing asks, and the next such event tries again.
  for (const event of ["session_tree", "session_compact"] as const)
    pi.on(event as "session_tree", (_event, ctx) => {
      // A pull request's draft waits only while the chat still has its entry.
      restoreDraft(pi, ctx);
      if (!currentRepo) return;
      // The doctor's goes by its record: posted again where the chat lost it.
      const repo = currentRepo;
      // Also with no record: what this chat still asked of it goes then.
      if (hostedObjective(pi) === undefined) {
        const waits = readDoctorQuestion(repo);
        if (waits) withdraw(waits.id);
        void askDoctorAgain(ctx, { pi, live: assertLive }, repo).catch(
          () => {},
        );
      }
      const key = selection.get()?.objective;
      if (!key) return;
      questions.withdraw(key);
      try {
        assertHeld(currentRepo, key);
      } catch {
        return;
      }
      reask(ctx, currentRepo);
      // The line that told the model of it may be gone as its entry was. Not
      // after a compaction, which may come in a run that answers the question.
      if (event !== "session_tree") return;
      const waits = questions.of(key) && waitingPlan(currentRepo, key);
      if (waits) note(waitsSays(waits.proposal));
      // One of a plan that is being replaced may be back.
      else if (passes.active.has(key))
        note(
          "A plan is being made now, and none waits for the user's approval.",
        );
    });
  pi.on("session_shutdown", async (event, ctx) => {
    if (visits) objectiveHost().left = ctx.sessionManager.getLeafId();
    // The objective sessions outlive every end of this one but the process's.
    // Where the user is in one stays known, for the session after a reload.
    visits?.close();
    visits = undefined;
    asHub = false;
    objectiveHost().listen(undefined);
    unlistenQuit?.();
    unlistenQuit = undefined;
    // The first that is heard of a quit by a signal or by Pi's own command.
    quitAtShutdown(event.reason);
    if (quitting()) await quit();
    else if (event.reason === "quit")
      // A hub ended this session of its: an ordinary stop, as it ever was.
      await Promise.all([stop(), objectiveHost().stopAll()]);
    else await stop();
    unregisterContext();
    unregisterClaim();
  });
}
