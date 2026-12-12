import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { type TSchema, Type } from "typebox";
import { ExecutionScope } from "../../core/execution/api.ts";
import { setStatusColor } from "../../core/footer/api.ts";
import { registerSlashAlias } from "../../core/modal/api.ts";
import {
  ChipLines,
  chip,
  errorMessage,
  registerNotices,
} from "../../core/notice/api.ts";
import { registerPullRequestContext } from "../../session/github/api.ts";
import { refreshWorktrees, worktrees } from "../../session/worktrees/api.ts";
import { approveDocument, registerDocuments } from "./approval.ts";
import {
  createObjCommand,
  createOrcaCommand,
  requireUI,
  runSummary,
} from "./commands.ts";
import { availableModels, defaultBase, resolveModels } from "./config.ts";
import { canonicalModel, commandSchema } from "./contracts.ts";
import {
  type ControllerDeps,
  OrcaController,
  progress,
  reportSchema,
} from "./controller.ts";
import { readinessSummary, runDoctor } from "./doctor.ts";
import { askStopMode, LoopExecutor, notRunning } from "./loop.ts";
import {
  OBJ_NOTICE,
  OBJECTIVE,
  ORCA,
  ORCA_NOTICE,
  objectiveLines,
  objNotice,
} from "./notice.ts";
import type { Objective } from "./objective.ts";
import { objectiveKeySchema, phaseId } from "./objective.ts";
import { planningSummary, planObjective } from "./objective-planning.ts";
import {
  investigateObjective,
  researchObjective,
  type SnapshotAgent,
} from "./objective-research.ts";
import {
  askRunStopMode,
  interruptedRun,
  latestRun,
  RunExecutor,
} from "./objective-run.ts";
import {
  objectiveAtPath,
  objectiveDigest,
  provisionObjective,
} from "./objective-session.ts";
import {
  loadInvestigations,
  loadObjective,
  loadPlan,
  loadResearch,
  provisioningOutcome,
} from "./objective-store.ts";
import {
  decide,
  decideParameters,
  objectiveParameters,
  readSection,
  writeObjective,
} from "./objective-tools.ts";
import { refreshObjectives, resetObjectives } from "./objective-view.ts";
import { orcaPullRequestContext } from "./pull-request.ts";
import {
  clearSelection,
  loadedObjective,
  requireObjective,
  selectObjective,
} from "./selection.ts";
import { stageRunner } from "./stage-runner.ts";
import { indicatorColor } from "./status.ts";
import {
  entriesSignature,
  NotBareLayout,
  type Repository,
  readJson,
  repository,
  runEntries,
  view,
} from "./store.ts";

const result = (value: unknown, summary: string) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  details: { summary },
});

/** What an objective tool's result carries for its rows. */
interface ToolDetails {
  summary?: string;
  /** The models that did the call's work, `provider/id`. */
  models?: string[];
}

/** The session's own model, `provider/id`, as a spawn from it inherits it. */
const sessionModel = (ctx: ExtensionContext) =>
  ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;

/** The models named as the footer names the session's: their ids alone. */
const modelNames = (models: readonly string[]) =>
  models.map((model) => model.slice(model.indexOf("/") + 1)).join(", ");

/**
 * The title row: the chip, the tool's label, then the models that did its
 * work. pi draws the call before the result, so the models the result
 * renderer stores in the row's state are read when the row is drawn.
 */
class ToolTitle implements Component {
  constructor(
    private readonly theme: Theme,
    private readonly label: string,
    private readonly state: { models?: string[] } | undefined,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const models = this.state?.models ?? [];
    return new ChipLines(
      `${chip(this.theme, OBJECTIVE)} `,
      this.theme.fg("toolTitle", this.theme.bold(this.label)) +
        (models.length ? this.theme.fg("dim", ` · ${modelNames(models)}`) : ""),
    ).render(width);
  }
}

function toolPresentation(
  label: string,
): Pick<ToolDefinition, "renderCall" | "renderResult"> {
  return {
    renderCall: (_args, theme, context) =>
      new ToolTitle(theme, label, context?.state),
    renderResult: (output, { isPartial }, theme, context) => {
      const details = output.details as ToolDetails | undefined;
      if (details?.models?.length && context?.state)
        context.state.models = details.models;
      const content = () =>
        output.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
      const text = context.isError
        ? content()
        : isPartial
          ? "Working…"
          : (details?.summary ?? content());
      return new Text(
        theme.fg(context.isError ? "error" : "muted", text),
        0,
        0,
      );
    },
  };
}

/**
 * Registers the `/orca` and `/obj` commands and the conversation tools; execution stays
 * in the loop and run executors. Which objective the conversation targets
 * is an in-memory selection cleared in every `session_start`; everything
 * else is durable under `.orca/pi/`.
 */
export default function orcaExtension(
  pi: ExtensionAPI,
  deps: ControllerDeps = {},
): void {
  const controller = new OrcaController(pi, deps);
  const loops = new LoopExecutor(pi, {
    ...(deps.agent ? { agent: deps.agent } : {}),
    // The ended loop's state rides along with the next message.
    onEnd: (ctx, repo, key, outcome) => {
      if (loadedObjective(repo) === key)
        void loadContext(
          ctx,
          repo,
          `The loop stopped: ${outcome.reason}`,
          false,
          `Loop stopped · ${outcome.done.length} phase${outcome.done.length === 1 ? "" : "s"} done`,
        );
    },
  });
  const runs = new RunExecutor(pi, {
    controller,
    refresh: (ctx) => refreshWorktrees(pi, ctx.cwd).catch(() => undefined),
    // The drained run's outcome rides along with the next message.
    onEnd: (ctx, repo, key, outcome) => {
      if (loadedObjective(repo) === key)
        void loadContext(
          ctx,
          repo,
          `The run ended: ${outcome.reason}`,
          false,
          `Run ended · ${outcome.drained ? `${outcome.drained.done.length} phase${outcome.drained.done.length === 1 ? "" : "s"} done` : "not drained"}`,
        );
    },
  });
  const researchScopes = new Set<ExecutionScope>();
  /** Each running tool call's recorder of the models its agents run on, by call id. */
  const workers = new Map<string, (model: string) => void>();
  /**
   * An objective tool: its rows wear the OBJECTIVE chip, and its result
   * names the models that did the work, the agents' it spawned or else the
   * session's own, streamed to the row as each agent starts.
   */
  const objTool = <P extends TSchema>(
    label: string,
    tool: Omit<ToolDefinition<P>, "label" | "renderCall" | "renderResult">,
  ): ToolDefinition<P> => ({
    ...tool,
    label,
    ...toolPresentation(label),
    execute: async (id, params, signal, update, ctx) => {
      const models: string[] = [];
      workers.set(id, (model) => {
        if (models.includes(model)) return;
        models.push(model);
        update?.({ content: [], details: { models: [...models] } });
      });
      try {
        const output = await tool.execute(id, params, signal, update, ctx);
        const session = sessionModel(ctx);
        return {
          ...output,
          details: {
            ...(output.details as ToolDetails | undefined),
            models: models.length ? models : session ? [session] : [],
          },
        };
      } finally {
        workers.delete(id);
      }
    },
  });
  let currentRepo: Repository | undefined;
  // Completion has no context of its own; the session's last one stands in.
  let currentCtx: ExtensionContext | undefined;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  const unregisterContext = registerPullRequestContext(
    orcaPullRequestContext(pi),
  );
  const getRepo = async (ctx: ExtensionContext) => {
    currentRepo = await repository(pi, ctx.cwd);
    return currentRepo;
  };
  let published: string | undefined;
  /**
   * The one publisher of `progress`. It lists every legacy run (the `o`
   * view reads them, never resumes them) and publishes only
   * when what the listing shows changed, so an idle tick costs no render.
   * Throws only when the storage root cannot be listed: a run whose records
   * are broken is a broken entry, not a failed refresh.
   */
  const refresh = (repo: Repository) => {
    const entries = runEntries(repo);
    const signature = entriesSignature(entries);
    if (signature === published) return;
    published = signature;
    try {
      progress.set(
        entries.flatMap((entry) => (entry.kind === "run" ? [entry.state] : [])),
      );
    } catch {
      // UI observers cannot prevent an approved run from starting.
    }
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
      const { records, state, digest } = await objectiveDigest(pi, repo, key);
      return {
        objective: {
          key,
          state,
          digest,
          ...records,
          proposal: records.proposal ?? null,
          research: loadResearch(repo, key) ?? null,
          investigations: loadInvestigations(repo, key).length,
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
    summary = "Context loaded",
  ) => {
    const instructions = fs.readFileSync(
      new URL("./conversation.md", import.meta.url),
      "utf8",
    );
    const context = await objectiveContext(ctx, repo);
    return {
      customType: "orca:context",
      content: `${instructions.trim()}\n\n## Conversation context\n\n${JSON.stringify({ request, capturedAt: new Date().toISOString(), ...context }, null, 2)}`,
      display: true,
      details: { summary, request },
    };
  };
  const loadContext = async (
    ctx: ExtensionContext,
    repo: Repository,
    request: string,
    triggerTurn: boolean,
    summary?: string,
    deliverAs: "followUp" | "nextTurn" = "followUp",
  ) =>
    pi.sendMessage(await contextMessage(ctx, repo, request, summary), {
      triggerTurn,
      deliverAs,
    });
  /**
   * Each new objective's provisioning, by key, while this session instance
   * lives: research waits for it after its own pass, so both run at once.
   * A later session reads the outcome from the objective's journal.
   */
  const provisioning = new Map<string, Promise<string | undefined>>();
  const provision = (repo: Repository, objective: Objective) => {
    const scope = new ExecutionScope();
    researchScopes.add(scope);
    provisioning.set(
      objective.key,
      provisionObjective(repo, objective, scope).finally(async () => {
        scope.close();
        await scope.drain();
        researchScopes.delete(scope);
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
  /**
   * The planning gate for objective `key`, approved in this session's UI;
   * an installed plan earns its chat line, whichever entry ran the gate.
   */
  const plan = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    signal?: AbortSignal,
    call?: string,
  ) => {
    const outcome = await planObjective(
      {
        ...snapshotAgent(ctx, repo, signal, call),
        approve: (title, document) =>
          approveDocument(pi, ctx, title, document, {
            signal,
            question: "Install this plan?",
            source: "objective",
            labels: { accept: "Approve", decline: "Decline" },
          }),
      },
      key,
    );
    if (outcome.status === "installed")
      try {
        objNotice(
          pi,
          objectiveLines.planInstalled(
            loadObjective(repo, key).title,
            outcome.proposal,
            outcome.plan?.phases ?? [],
          ),
          "success",
        );
      } catch {
        /* observer only */
      }
    return outcome;
  };
  // Padded as pi pads its own messages; expanded, it says what was asked.
  pi.registerMessageRenderer<{ summary: string; request?: string }>(
    "orca:context",
    (message, options, theme) =>
      new ChipLines(
        `${chip(theme, OBJECTIVE)} `,
        theme.fg("text", message.details?.summary ?? "Context loaded"),
        options.expanded && message.details?.request
          ? [theme.fg("muted", message.details.request)]
          : [],
        options.outputPad,
      ),
  );
  registerNotices(pi, ORCA_NOTICE, ORCA);
  registerNotices(pi, OBJ_NOTICE, OBJECTIVE);
  registerDocuments(pi);
  // The footer indicator wears its status table row's color.
  setStatusColor("orca", indicatorColor);
  const orca = createOrcaCommand({
    pi,
    getRepo,
    doctor: (ctx, mode) =>
      runDoctor(
        ctx,
        {
          pi,
          agent: deps.agent ?? stageRunner(ctx),
          scopes: researchScopes,
        },
        mode,
      ),
    availableModels: () => (currentCtx ? availableModels(currentCtx) : []),
  });
  const obj = createObjCommand({
    pi,
    getRepo,
    refresh,
    loadContext,
    provision,
    plan: (ctx, repo, key) => plan(ctx, repo, key),
    loops,
    runs,
  });
  for (const command of [orca, obj])
    pi.registerCommand(command.name, {
      description: command.description,
      handler: command.handler,
      getArgumentCompletions: command.getArgumentCompletions,
    });
  registerSlashAlias(pi, {
    name: "orca",
    description: "Orca: :orca [init|doctor|config] …",
    verbs: { names: orca.verbs },
  });
  registerSlashAlias(pi, {
    name: "obj",
    description:
      "Objectives: :obj [new|open|plan|loop|run|stop|status|archive] …",
    verbs: { names: obj.verbs },
  });
  pi.registerTool(
    objTool("Run", {
      name: "obj_run",
      description:
        "For the loaded objective (pass `objective`, its key): `start` builds its pending phases that can run (or the `phases` named, whose dependencies must be done or named too) in parallel, each in its own worktree, merged into an integration branch that fast-forwards the objective's branch when the run drains; it resumes the objective's interrupted run instead when there is one. The user approves it in one Yes/No. Refuses without .orca/checks.json, while a decision is open, while the objective worktree is dirty, or while another executor runs. `status` reports the objective's latest run. Stop a run with obj_stop.",
      parameters: Type.Object(
        {
          objective: objectiveKeySchema,
          action: Type.Union([Type.Literal("start"), Type.Literal("status")]),
          phases: Type.Optional(Type.Array(phaseId, { uniqueItems: true })),
        },
        { additionalProperties: false },
      ),
      execute: async (_id, params, signal, _update, ctx) => {
        signal?.throwIfAborted();
        const repo = await getRepo(ctx);
        const key = requireObjective(repo, params.objective);
        if (params.action === "start") {
          requireUI(ctx);
          const run = await runs.start(ctx, repo, key, {
            phases: params.phases ?? [],
          });
          if (!run)
            return result(
              { objective: key, status: "declined" },
              "Run declined",
            );
          return result(
            {
              objective: key,
              status: run.resumed ? "resumed" : "started",
              run: run.run,
              runId: run.id,
              phases: run.phases,
            },
            `Run ${run.run} ${run.resumed ? "resumed" : "started"} · ${run.phases.join(", ") || "drain"}`,
          );
        }
        const manifest = latestRun(repo, key);
        if (!manifest)
          return result(
            { objective: key, run: null },
            "No run of this objective yet",
          );
        const file = path.join(manifest.directory, "report.json");
        const state = view(manifest);
        return result(
          {
            objective: key,
            run: manifest.objective?.run,
            runId: manifest.id,
            running: runs.active.get(key)?.id === manifest.id,
            interrupted: interruptedRun(loadPlan(repo, key)) === manifest.id,
            progress: state,
            report: fs.existsSync(file) ? readJson(file, reportSchema) : null,
          },
          `${manifest.objective?.run} · ${runSummary(state)}`,
        );
      },
    }),
  );
  pi.registerTool(
    objTool("Investigate", {
      name: "obj_investigate",
      description:
        "Run a read-only research agent for codebase questions or an independent audit agent for the loaded objective (pass `objective`, its key), in an isolated snapshot of the objective branch's tip. Findings are saved with the objective.",
      parameters: Type.Object(
        {
          objective: objectiveKeySchema,
          kind: Type.Union([Type.Literal("research"), Type.Literal("audit")]),
          question: Type.String({ minLength: 1 }),
        },
        { additionalProperties: false },
      ),
      execute: async (id, params, signal, _update, ctx) => {
        const repo = await getRepo(ctx);
        const { objective, kind, question } = params;
        const key = requireObjective(repo, objective);
        const investigation = await investigateObjective(
          snapshotAgent(ctx, repo, signal, id),
          key,
          { kind, question },
        );
        return result(
          investigation,
          `${kind === "audit" ? "Audit" : "Research"} ${investigation.status} · findings saved with the objective`,
        );
      },
    }),
  );
  pi.registerTool(
    objTool("Context", {
      name: "obj_context",
      description:
        "Reload the loaded objective (digest, state, records, research), model defaults and the default base. Does not load an objective or start planning or execution.",
      parameters: Type.Object({}),
      execute: async (_id, _params, _signal, _update, ctx) => {
        const repo = await getRepo(ctx);
        return result(await objectiveContext(ctx, repo), "Context refreshed");
      },
    }),
  );
  pi.registerTool(
    objTool("Research", {
      name: "obj_research",
      description:
        "Research the loaded objective (pass `objective`, its key) in an isolated snapshot of its base commit, once, before discussing; it then reports the objective worktree's provisioning. Failure is disclosed and saved.",
      parameters: Type.Object(
        { objective: objectiveKeySchema },
        { additionalProperties: false },
      ),
      execute: async (id, params, signal, _update, ctx) => {
        signal?.throwIfAborted();
        const repo = await getRepo(ctx);
        const key = requireObjective(repo, params.objective);
        const { research, restored } = await researchObjective(
          snapshotAgent(ctx, repo, signal, id),
          key,
        );
        const objective = loadObjective(repo, key);
        // Provisioning ran beside research; its outcome is mentioned once.
        const [worktree, readiness] = await Promise.all([
          provisioningWarning(repo, key),
          readinessSummary(pi, repo.root, objective.base.ref),
        ]);
        return result(
          {
            objective: key,
            research,
            restored,
            provisioning: { worktree, readiness },
          },
          research.status === "completed"
            ? `Research ${restored ? "restored" : "completed"}`
            : "Research unavailable · continue from the idea",
        );
      },
    }),
  );
  pi.registerTool(
    objTool("Update", {
      name: "obj_update",
      description:
        "Read the loaded objective's digest or one section (objective, decisions, phases, report, research, investigations), and write its title, outcome, requirements, non-goals, constraints or direction as the discussion settles them. Each field written replaces the stored one, lists whole: keep ids, omit the id of a new requirement or constraint. Pass `objective`, the loaded objective's key.",
      parameters: objectiveParameters,
      execute: async (_id, params, signal, _update, ctx) => {
        signal?.throwIfAborted();
        const repo = await getRepo(ctx);
        const key = requireObjective(repo, params.objective);
        if (params.write) writeObjective(repo, key, params.write);
        const section = params.read ?? "digest";
        if (section === "digest") {
          const { state, digest } = await objectiveDigest(pi, repo, key);
          return result(
            { objective: key, state, digest },
            params.write ? "Objective saved" : digest.split("\n")[0],
          );
        }
        return result(
          { objective: key, [section]: readSection(repo, key, section) },
          params.write ? "Objective saved" : `Objective · ${section}`,
        );
      },
    }),
  );
  pi.registerTool(
    objTool("Decision", {
      name: "obj_decide",
      description:
        "Add a decision to the loaded objective (no id: the next D<n>, with its question) or update one (its id). state: open for a question raised, decided (with the decision) for one settled, deferred for one set aside. Pass `objective`, the loaded objective's key.",
      parameters: decideParameters,
      execute: async (_id, params, signal, _update, ctx) => {
        signal?.throwIfAborted();
        const repo = await getRepo(ctx);
        const { objective, ...input } = params;
        const key = requireObjective(repo, objective);
        const decision = decide(repo, key, input);
        return result(
          { objective: key, decision },
          `${decision.id} ${decision.state} · ${decision.question}`,
        );
      },
    }),
  );
  pi.registerTool(
    objTool("Plan", {
      name: "obj_plan",
      description:
        "Run the loaded objective's planning gate: the planner writes phases with dependencies, files and acceptance in a read-only snapshot of the objective branch, validation refusals go back to it once, the plan review gets one final revision for critical or high findings, and the user approves or declines the plan in a dialog. Only an approved plan is installed. Call it when the user says go and no decision is open. Pass `objective`, the loaded objective's key.",
      parameters: Type.Object(
        { objective: objectiveKeySchema },
        { additionalProperties: false },
      ),
      execute: async (id, params, signal, _update, ctx) => {
        requireUI(ctx);
        signal?.throwIfAborted();
        const repo = await getRepo(ctx);
        const key = requireObjective(repo, params.objective);
        const outcome = await plan(ctx, repo, key, signal, id);
        const { state, digest } = await objectiveDigest(pi, repo, key);
        // The digest lists the installed phases; the plan itself stays on disk.
        const { plan: _installed, ...told } =
          outcome.status === "invalid"
            ? { ...outcome, plan: undefined }
            : outcome;
        return result(
          { objective: key, ...told, state, digest },
          planningSummary(outcome).split("\n")[0],
        );
      },
    }),
  );
  pi.registerTool(
    objTool("Loop", {
      name: "obj_loop",
      description:
        "Start the loop on the loaded objective: its pending phases, one after another in file order, in the objective worktree, one commit each on its branch; an interrupted (active) phase resumes first. Stops when none is left, after `until` (a phase id), when a phase blocks, or when stopped. Once the last phase is done it runs final acceptance on the committed tip; regressions become a fix phase it runs before verifying again, and a failure after that, or a gap, is put to the user (fix, discuss, accept, stop). With every phase done and final acceptance pending (state `verify`), it runs only that. A phase has no round cap; its stop points (review rounds that stall: a finding back after its repair, more blocking findings than the review before, or a fifth review that still blocks; checks still red after their repair; a commit refused twice) are put to the user in pick mode. With `phase` (title, goal, 1–3 acceptance commands), first adds that ad-hoc phase, validated but not confirmed, and runs it without the planner. Refuses without .orca/checks.json, while a decision is open, or while another executor runs. Call it when the user says go on a ready objective, or to resume an active one. Pass `objective`, the loaded objective's key.",
      parameters: Type.Object(
        {
          objective: objectiveKeySchema,
          until: Type.Optional(phaseId),
          phase: Type.Optional(
            Type.Object(
              {
                title: Type.String({ minLength: 1 }),
                goal: Type.String({ minLength: 1 }),
                acceptance: Type.Array(commandSchema, {
                  minItems: 1,
                  maxItems: 3,
                }),
              },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
      execute: async (_id, params, signal, _update, ctx) => {
        requireUI(ctx);
        signal?.throwIfAborted();
        const repo = await getRepo(ctx);
        const key = requireObjective(repo, params.objective);
        const loop = await loops.start(ctx, repo, key, {
          ...(params.until ? { until: params.until } : {}),
          ...(params.phase ? { adHoc: params.phase } : {}),
        });
        return result(
          {
            objective: key,
            status: "started",
            phases: loop.phases,
            adHoc: loop.adHoc?.id ?? null,
          },
          `Loop started · ${loop.phases.join(", ") || "final acceptance"}`,
        );
      },
    }),
  );
  pi.registerTool(
    objTool("Stop", {
      name: "obj_stop",
      description:
        "Stop the loaded objective's running loop or run. For a loop, `mode`: `after` lets the current phase commit, then stops (with `after: P<n>`, stops once that later phase is done instead); `now` stops at the next checkpoint, leaving the phase active for the next loop to resume. For a run, `after` starts no new phase and lets the ones in flight finish; `now` stops at the next checkpoint; either way the run then drains, fast-forwarding the objective's branch with what was delivered (`after: P<n>` is the loop's only). Without `mode` the user is asked. Pass `objective`, the loaded objective's key.",
      parameters: Type.Object(
        {
          objective: objectiveKeySchema,
          mode: Type.Optional(
            Type.Union([Type.Literal("now"), Type.Literal("after")]),
          ),
          after: Type.Optional(phaseId),
        },
        { additionalProperties: false },
      ),
      execute: async (_id, params, signal, _update, ctx) => {
        signal?.throwIfAborted();
        const repo = await getRepo(ctx);
        const key = requireObjective(repo, params.objective);
        const running = runs.active.get(key);
        if (running) {
          if (params.after)
            throw new Error(
              "`after: P<n>` stops a loop; a run stops after the phases in flight",
            );
          let mode = params.mode;
          if (!mode) {
            requireUI(ctx);
            mode = await askRunStopMode(ctx);
          }
          if (!mode)
            return result(
              { objective: key, status: "running", run: running.run },
              "Run keeps running",
            );
          running.stop(mode);
          return result(
            { objective: key, status: "stopping", mode, run: running.run },
            mode === "now"
              ? `Run ${running.run} stopping at its next checkpoint, then draining`
              : `Run ${running.run} starts no new phase; it drains once the ones in flight finish`,
          );
        }
        const loop = loops.active.get(key);
        if (!loop) {
          const plan = loadPlan(repo, key);
          const interrupted = interruptedRun(plan);
          const message = interrupted
            ? `No run runs in this session; ${interrupted} was interrupted and /obj run resumes it.`
            : notRunning(plan);
          return result(
            { objective: key, status: "not-running", message },
            message,
          );
        }
        let mode = params.mode ?? (params.after ? "after" : undefined);
        if (!mode) {
          requireUI(ctx);
          mode = await askStopMode(ctx, loop);
        }
        if (!mode)
          return result(
            { objective: key, status: "running" },
            "Loop keeps running",
          );
        loop.stop(mode, params.after);
        return result(
          {
            objective: key,
            status: "stopping",
            mode,
            ...(params.after ? { after: params.after } : {}),
          },
          mode === "now"
            ? "Loop stopping at its next checkpoint"
            : `Loop stops after ${params.after ?? loop.current() ?? "the current phase"}`,
        );
      },
    }),
  );
  pi.on("session_start", async (_event, ctx) => {
    if (refreshTimer) clearInterval(refreshTimer);
    currentRepo = undefined;
    currentCtx = ctx;
    // Selection lives as long as this session instance: nothing is restored.
    clearSelection();
    published = undefined;
    progress.set([]);
    resetObjectives();
    ctx.ui.setStatus("orca", undefined);
    try {
      const repo = await getRepo(ctx);
      let unavailable = false;
      const tick = () => {
        try {
          refresh(repo);
          refreshObjectives(repo, loadedObjective(repo));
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
      // A session in an objective's worktree works on that objective: it is
      // loaded, and its context rides along with the next message.
      const key = objectiveAtPath(repo, ctx.cwd);
      if (key) {
        selectObjective(repo, key);
        await loadContext(
          ctx,
          repo,
          "This session is in the objective's worktree, so the objective is loaded. Continue where it stands; loading does not authorize planning or execution.",
          false,
          `Objective loaded · ${loadObjective(repo, key).title}`,
          "nextTurn",
        );
      }
    } catch (error) {
      // An ordinary checkout is simply not Orca's place; say nothing there.
      if (error instanceof NotBareLayout) return;
      ctx.ui.notify(`Orca context unavailable: ${errorMessage(error)}`, "info");
    }
  });
  const stop = async () => {
    if (refreshTimer) clearInterval(refreshTimer);
    for (const scope of researchScopes) scope.cancel();
    await Promise.all([runs.stopAll(), controller.stopAll(), loops.stopAll()]);
    await Promise.all([...researchScopes].map((scope) => scope.drain()));
  };
  // A loop or run executes inside this session instance, so a switch, fork,
  // /new or /resume would kill it. Refuse those while one executes; /reload
  // and quitting cannot be refused and still stop it in shutdown.
  const guard = (_event: unknown, ctx: ExtensionContext) => {
    const building = [...loops.active.values(), ...runs.active.values()];
    if (!building.length) return;
    ctx.ui.notify(
      `Orca is building ${building.map((executor) => executor.title).join(", ")} here. Wait for it, or stop it with /obj stop.`,
      "warning",
    );
    return { cancel: true };
  };
  pi.on("session_before_switch", guard);
  pi.on("session_before_fork", guard);
  pi.on("session_shutdown", async () => {
    await stop();
    unregisterContext();
  });
}
