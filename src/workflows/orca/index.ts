import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  acquireOwnership,
  ExecutionScope,
  scopedExec,
  withExecutionScope,
} from "../../core/execution/api.ts";
import { setStatusColor } from "../../core/footer/api.ts";
import { registerSlashAlias } from "../../core/modal/api.ts";
import {
  ChipLines,
  chip,
  errorMessage,
  registerNotices,
} from "../../core/notice/api.ts";
import {
  provisionWarning,
  provisionWorktree,
} from "../../core/provision/api.ts";
import { integrationGit } from "../../core/worktree/api.ts";
import { registerPullRequestContext } from "../../session/github/api.ts";
import { refreshWorktrees, worktrees } from "../../session/worktrees/api.ts";
import { approveDocument, registerDocuments } from "./approval.ts";
import { checkDefaults } from "./checks.ts";
import {
  type ContextFlow,
  createOrcaCommand,
  requireUI,
  runSummary,
} from "./commands.ts";
import { availableModels, defaultBase, resolveModels } from "./config.ts";
import {
  type Brief,
  type Command,
  commandSchema,
  contentSchema,
  identifier,
  optionsSchema,
  type RunOptions,
  unique,
  validate,
} from "./contracts.ts";
import {
  type ControllerDeps,
  OrcaController,
  progress,
  renderRunReport,
  reportSchema,
  runUsage,
} from "./controller.ts";
import { readinessSummary, runDoctor } from "./doctor.ts";
import { investigateResolution } from "./investigation.ts";
import { askStopMode, LoopExecutor, notRunning } from "./loop.ts";
import { ORCA, ORCA_NOTICE, objectiveLines, orcaNotice } from "./notice.ts";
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
import { pendingResolutions } from "./resolution.ts";
import { validateModels, worktreeName } from "./runtime.ts";
import {
  activeRun,
  clearSelection,
  currentPreparation,
  loadedObjective,
  requireObjective,
  requirePreparation,
  selectedRunProblem,
  selectObjective,
  selectPreparation,
  selectRun,
} from "./selection.ts";
import { readTools, stageRunner } from "./stage-runner.ts";
import { indicatorColor } from "./status.ts";
import {
  atomicText,
  briefDigest,
  digest,
  entriesSignature,
  event,
  id,
  launchPreparation,
  NotBareLayout,
  preparationDir,
  preparationLaunch,
  type Repository,
  readJson,
  renderBrief,
  repository,
  requestCancellation,
  runEntries,
  savePreparation,
  view,
} from "./store.ts";

const result = (value: unknown, summary: string) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  details: { summary },
});

const LAUNCH_TERMS =
  "Execution uses isolated trusted Pi children. Do not check out/register the deliverable using external Git clients until execution drains. Project setup/cleanup commands must be repeatable in owned worktrees; checks and cleanup must keep verification candidates unchanged and keep credentials outside artifacts.";

/** The launch dialog's summary and the full brief it can open, both Markdown. */
export function renderLaunch(
  brief: Brief,
  options: RunOptions,
  baseCommit: string,
  provisioning?: string,
  /** Whether the checks are exactly the installed `.orca/checks.json`'s. */
  checksFromFile = false,
): { summary: string; details: string } {
  const c = brief.content;
  const research =
    brief.research?.commit === baseCommit
      ? "at this base"
      : "stale or unavailable; spec will explore afresh";
  const count = (n: number, noun: string) =>
    `${n} ${noun}${n === 1 ? "" : "s"}`;
  const commands = (list: Command[]) =>
    list.length
      ? list
          .map(
            (c) =>
              `- ${c.id}: \`${[c.command, ...c.args].join(" ")}\` (${c.timeout / 1000}s)`,
          )
          .join("\n")
      : "- none";
  const base = `\`${options.baseRef}\` (${baseCommit.slice(0, 12)})`;
  const summary =
    `## ${c.title}\n\n${c.outcome}\n\n` +
    `- **Scope:** ${count(c.requirements.length, "requirement")} (${c.requirements.map((r) => r.id).join(", ")}), ${count(c.nonGoals.length, "non-goal")}, ${count(c.constraints.length, "constraint")}\n` +
    `- **Base:** ${base} → \`feature/${options.slug}\`\n` +
    `- **Checks:** ${count(options.checks.length, "check")}, ${count(options.finalChecks.length, "final check")}${checksFromFile ? " (from .orca/checks.json)" : ""}\n` +
    `- **Mode:** ${c.checkpoint} · ${c.doubtRule} · concurrency ${options.concurrency}\n` +
    `- **Research:** ${research}\n` +
    (provisioning ? `- ${provisioning}\n` : "") +
    `\n${LAUNCH_TERMS}\n`;
  const details =
    `${renderBrief(brief)}\n## Launch settings\n\n` +
    `- Base: ${base}\n- Deliverable: \`feature/${options.slug}\`\n` +
    `- Concurrency ${options.concurrency} · repair rounds ${options.repairRounds} · agent attempts ${options.agentAttempts} · publication attempts ${options.publicationAttempts}\n` +
    `- Environment: ${options.environmentPolicy}\n` +
    `- Research: ${research}\n` +
    (provisioning ? `- ${provisioning}\n` : "") +
    `\n### Models\n\n${Object.entries(options.models)
      .map(
        ([stage, m]) => `- ${stage}: \`${m.model}\` · thinking ${m.thinking}`,
      )
      .join("\n")}\n\n` +
    `### Checks\n\n${commands(options.checks)}\n\n` +
    `### Final checks\n\n${commands(options.finalChecks)}\n\n` +
    `### Setup\n\n${commands(options.setup)}\n\n` +
    `### Cleanup\n\n${commands(options.cleanup)}\n\n` +
    `${LAUNCH_TERMS}\n`;
  return { summary, details };
}

function toolPresentation(
  label: string,
): Pick<ToolDefinition, "renderCall" | "renderResult"> {
  return {
    renderCall: (_args, theme) =>
      new ChipLines(
        `${chip(theme, ORCA)} `,
        theme.fg("toolTitle", theme.bold(label)),
      ),
    renderResult: (output, { isPartial }, theme, context) => {
      const details = output.details as { summary?: string } | undefined;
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

async function preflight(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  repo: Repository,
  options: RunOptions,
): Promise<string> {
  validate(optionsSchema, options, "run options");
  unique(
    options.checks.map((c) => c.id),
    "integration check IDs",
  );
  await validateModels(ctx, { options });
  const git = integrationGit(pi, repo.commonDir);
  const targetRef = `refs/heads/feature/${options.slug}`;
  await git.run(["check-ref-format", targetRef]);
  if (await git.resolve(targetRef).catch(() => undefined))
    throw new Error(`Deliverable already exists: ${targetRef}`);
  if (await git.occupied(targetRef))
    throw new Error("Deliverable is checked out");
  // Worktrees are named after the slug alone, so a finished run's retained base
  // blocks the name until it is removed or the new run picks another slug.
  const leftover = path.join(repo.root, worktreeName({ options }, "base"));
  if (fs.existsSync(leftover))
    throw new Error(
      `Leftover worktree from a previous run: ${leftover}; remove it or pick another slug`,
    );
  const base = await git.resolve(options.baseRef);
  fs.mkdirSync(repo.storage, { recursive: true });
  fs.accessSync(repo.storage, fs.constants.W_OK);
  const cli = await pi.exec("pi", ["--help"], { cwd: ctx.cwd, timeout: 10000 });
  if (
    cli.code !== 0 ||
    !cli.stdout.includes("--tools") ||
    !cli.stdout.includes("--approve")
  )
    throw new Error("Pi child CLI/tool/trust capabilities unavailable");
  return base;
}

/**
 * Registers the `/orca` command and the conversation tools; execution stays in
 * the controller. Which run and preparation the conversation targets is an
 * in-memory selection cleared in every `session_start`; everything else is
 * durable under `.orca/pi/`.
 */
export default function orcaExtension(
  pi: ExtensionAPI,
  deps: ControllerDeps = {},
): void {
  const controller = new OrcaController(pi, {
    ...deps,
    onResolution: (ctx, repo, manifest) => {
      if (activeRun(repo)?.id === manifest.id)
        void discussResolution(ctx, repo);
    },
  });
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
          "objective",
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
          "objective",
        );
    },
  });
  const researchScopes = new Set<ExecutionScope>();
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
   * The one publisher of `progress`. It lists every run and publishes only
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
   * The selected run's records, each read on its own: any that fails leaves
   * no active run and says why, rather than failing the tool.
   */
  const activeSnapshot = (repo: Repository) => {
    const active = activeRun(repo);
    if (!active) {
      const problem = selectedRunProblem(repo);
      return problem ? { activeRun: null, problem } : { activeRun: null };
    }
    try {
      const report = path.join(active.directory, "report.json");
      return {
        activeRun: {
          manifest: active,
          progress: view(active),
          resolutions: pendingResolutions(active),
          report: fs.existsSync(report) ? readJson(report, reportSchema) : null,
          usage: runUsage(active),
        },
      };
    } catch (error) {
      return {
        activeRun: null,
        problem: errorMessage(error),
      };
    }
  };
  const snapshot = (ctx: ExtensionContext, repo: Repository) => {
    const configured = resolveModels(ctx, repo);
    return {
      repository: repo,
      ...activeSnapshot(repo),
      preparation: currentPreparation(repo) ?? null,
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
      thinking: ctx.thinkingLevel,
      defaults: {
        // The per-stage table /orca config chose, resolved against this
        // session; the launch dialog still pins whatever the interview sends.
        models: configured.models,
        modelFallbacks: configured.fallbacks,
        // The default worktree's branch; null leaves the base to this session.
        baseRef: defaultBase(worktrees.get()),
        concurrency: 2,
        repairRounds: 2,
        agentAttempts: 2,
        publicationAttempts: 2,
        // Prefilled from .orca/checks.json: phase checks gate every item,
        // final checks run in final acceptance. Null when there is none.
        ...(checkDefaults(repo.root) ?? { checks: null, finalChecks: null }),
      },
    };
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
    flow: ContextFlow = "run",
  ) => {
    const instructions = fs.readFileSync(
      new URL(
        flow === "objective" ? "./conversation.md" : "./conversation-runs.md",
        import.meta.url,
      ),
      "utf8",
    );
    const context =
      flow === "objective"
        ? await objectiveContext(ctx, repo)
        : snapshot(ctx, repo);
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
    flow: ContextFlow = "run",
    deliverAs: "followUp" | "nextTurn" = "followUp",
  ) =>
    pi.sendMessage(await contextMessage(ctx, repo, request, summary, flow), {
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
  const snapshotAgent = (
    ctx: ExtensionContext,
    repo: Repository,
    signal: AbortSignal | undefined,
  ): SnapshotAgent => ({
    exec: pi,
    ctx,
    repo,
    agent: deps.agent ?? stageRunner(ctx),
    scopes: researchScopes,
    signal,
  });
  /**
   * The planning gate for objective `key`, approved in this session's UI;
   * an installed plan earns its chat line, whichever entry ran the gate.
   */
  const plan = async (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    signal?: AbortSignal,
  ) => {
    const outcome = await planObjective(
      {
        ...snapshotAgent(ctx, repo, signal),
        approve: (title, document) =>
          approveDocument(pi, ctx, title, document, {
            signal,
            question: "Install this plan?",
            labels: { accept: "Approve", decline: "Decline" },
          }),
      },
      key,
    );
    if (outcome.status === "installed")
      try {
        orcaNotice(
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
  const discussResolution = (ctx: ExtensionContext, repo: Repository) =>
    loadContext(
      ctx,
      repo,
      "Discuss the active run's pending blocker in normal chat. Explain the problem and affected requirements, investigate with orca_investigate when evidence is insufficient, and propose concrete solutions with tradeoffs and a recommendation. Keep execution paused until the user explicitly chooses a correction and asks to retry. Use orca_resolve for that exact request; do not open a correction dialog.",
      true,
      "Blocker · discussing solutions",
    );
  // Padded as pi pads its own messages; expanded, it says what was asked.
  pi.registerMessageRenderer<{ summary: string; request?: string }>(
    "orca:context",
    (message, options, theme) =>
      new ChipLines(
        `${chip(theme, ORCA)} `,
        theme.fg("text", message.details?.summary ?? "Context loaded"),
        options.expanded && message.details?.request
          ? [theme.fg("muted", message.details.request)]
          : [],
        options.outputPad,
      ),
  );
  registerNotices(pi, ORCA_NOTICE, ORCA);
  registerDocuments(pi);
  // The footer indicator wears its status table row's color.
  setStatusColor("orca", indicatorColor);
  const orca = createOrcaCommand({
    pi,
    controller,
    getRepo,
    refresh,
    loadContext,
    discussResolution,
    provision,
    plan: (ctx, repo, key) => plan(ctx, repo, key),
    loops,
    runs,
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
  pi.registerCommand(orca.name, {
    description: orca.description,
    handler: orca.handler,
    getArgumentCompletions: orca.getArgumentCompletions,
  });
  registerSlashAlias(pi, {
    name: "orca",
    description:
      "Orca: :orca [new|open|plan|loop|run|stop|status|archive|init|doctor|config|prepare|list|retry|cancel] …",
    verbs: { names: orca.verbs },
  });
  pi.registerTool({
    name: "orca_run",
    label: "Manage Orca run",
    ...toolPresentation("Orca run"),
    description:
      "For the loaded objective (pass `objective`, its key): `start` builds its pending phases that can run (or the `phases` named, whose dependencies must be done or named too) in parallel, each in its own worktree, merged into an integration branch that fast-forwards the objective's branch when the run drains; it resumes the objective's interrupted run instead when there is one. The user approves it in one Yes/No. Refuses without .orca/checks.json, while a decision is open, while the objective worktree is dirty, or while another executor runs. `status` reports the objective's latest run. Stop a run with orca_stop. For a run of the run flow (pass `runId` instead): inspect, continue/recover, or cancel the active run by exact ID; continuation requires the user's instruction. Select those runs with /orca list.",
    parameters: Type.Object(
      {
        objective: Type.Optional(objectiveKeySchema),
        runId: Type.Optional(identifier),
        action: Type.Union([
          Type.Literal("start"),
          Type.Literal("status"),
          Type.Literal("continue"),
          Type.Literal("cancel"),
        ]),
        phases: Type.Optional(Type.Array(phaseId, { uniqueItems: true })),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      signal?.throwIfAborted();
      const repo = await getRepo(ctx);
      if ((params.objective === undefined) === (params.runId === undefined))
        throw new Error("Pass exactly one of objective and runId");
      if (params.objective !== undefined) {
        const key = requireObjective(repo, params.objective);
        if (params.action === "start" || params.action === "continue") {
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
            `Orca run ${run.run} ${run.resumed ? "resumed" : "started"} · ${run.phases.join(", ") || "drain"}`,
          );
        }
        if (params.action === "cancel")
          throw new Error("Stop an objective's run with orca_stop");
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
      }
      if (params.action === "start")
        throw new Error("A run of the run flow starts from orca_launch");
      const manifest = activeRun(repo);
      if (!manifest || manifest.id !== params.runId)
        throw new Error("Run is not active. Select it with /orca list.");
      if (params.action === "continue") {
        requireUI(ctx);
        controller.start(ctx, repo, manifest);
        return result(
          {
            status: "started",
            runId: manifest.id,
            directory: manifest.directory,
          },
          "Orca run started",
        );
      }
      if (params.action === "cancel") {
        const message = requestCancellation(manifest);
        return result(
          { message, run: view(manifest) },
          message.replace(
            /Cancellation requested \([^)]*\)/,
            "Cancellation requested",
          ),
        );
      }
      const file = path.join(manifest.directory, "report.json");
      const report = fs.existsSync(file)
        ? readJson(file, reportSchema)
        : undefined;
      if (report)
        atomicText(
          path.join(manifest.directory, "report.md"),
          renderRunReport(manifest, report),
        );
      const run = view(manifest);
      return result(
        { run, report, resolutions: pendingResolutions(manifest) },
        runSummary(run),
      );
    },
  });
  pi.registerTool({
    name: "orca_investigate",
    label: "Investigate Orca blocker",
    ...toolPresentation("Investigate Orca blocker"),
    description:
      "Run a read-only research agent for codebase questions or an independent audit agent, in an isolated snapshot. For the loaded objective, pass `objective` (its key): it investigates at the objective branch's tip and saves findings with the objective. For a run's pending blocker, pass runId, requestId and requestDigest instead: it saves findings with the run without resuming execution or approving a correction.",
    parameters: Type.Object(
      {
        objective: Type.Optional(objectiveKeySchema),
        runId: Type.Optional(identifier),
        requestId: Type.Optional(identifier),
        requestDigest: Type.Optional(Type.String({ minLength: 1 })),
        kind: Type.Union([Type.Literal("research"), Type.Literal("audit")]),
        question: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      const repo = await getRepo(ctx);
      const { objective, runId, requestId, requestDigest, kind, question } =
        params;
      if (objective !== undefined) {
        if (runId ?? requestId ?? requestDigest)
          throw new Error(
            "Name either the objective or a run's blocker, not both",
          );
        const key = requireObjective(repo, objective);
        const investigation = await investigateObjective(
          snapshotAgent(ctx, repo, signal),
          key,
          { kind, question },
        );
        return result(
          investigation,
          `Orca ${kind} ${investigation.status} · findings saved with the objective`,
        );
      }
      if (
        runId === undefined ||
        requestId === undefined ||
        requestDigest === undefined
      )
        throw new Error(
          "Name the loaded objective, or a run's runId, requestId and requestDigest",
        );
      const manifest = activeRun(repo);
      if (!manifest || manifest.id !== runId)
        throw new Error("Run is not active. Select it with /orca list.");
      const investigation = await investigateResolution(
        ctx,
        repo,
        manifest,
        { requestId, requestDigest, kind, question },
        deps.agent ?? stageRunner(ctx),
        researchScopes,
        signal,
      );
      return result(
        investigation,
        `Orca ${kind} ${investigation.status} · findings saved`,
      );
    },
  });
  pi.registerTool({
    name: "orca_resolve",
    label: "Apply Orca correction",
    ...toolPresentation("Apply Orca correction"),
    description:
      "Save the correction explicitly chosen by the user in chat and authorize one revision of the exact pending blocker. Call only after the user asks to apply it and retry; questions, investigation findings and /orca retry alone are not authorization. Preserves the approved brief, frozen planning spec, validation, review and limits.",
    parameters: Type.Object(
      {
        runId: identifier,
        requestId: identifier,
        requestDigest: Type.String({ minLength: 1 }),
        resolution: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      signal?.throwIfAborted();
      const repo = await getRepo(ctx);
      const manifest = activeRun(repo);
      if (!manifest || manifest.id !== params.runId)
        throw new Error("Run is not active. Select it with /orca list.");
      if (view(manifest).status === "finished")
        throw new Error("No eligible pending resolution");
      controller.start(ctx, repo, manifest, {
        resolution: {
          requestId: params.requestId,
          requestDigest: params.requestDigest,
          resolution: params.resolution,
        },
      });
      refresh(repo);
      return result(
        { runId: manifest.id, requestId: params.requestId, status: "started" },
        "Orca correction saved · revision started",
      );
    },
  });
  pi.registerTool({
    name: "orca_context",
    label: "Refresh Orca context",
    ...toolPresentation("Orca context"),
    description:
      "Reload the loaded objective (digest, state, records, research), the active run, current preparation, model defaults and limits. Does not load or select work, or start execution.",
    parameters: Type.Object({}),
    execute: async (_id, _params, _signal, _update, ctx) => {
      const repo = await getRepo(ctx);
      return result(
        { ...snapshot(ctx, repo), ...(await objectiveSnapshot(repo)) },
        "Orca context refreshed",
      );
    },
  });
  pi.registerTool({
    name: "orca_research",
    label: "Research Orca objective",
    ...toolPresentation("Research Orca objective"),
    description:
      "Research the loaded objective (pass `objective`, its key) in an isolated snapshot of its base commit, once, before discussing; it then reports the objective worktree's provisioning. For the run flow, pass a preparationId (and optional baseRef) instead. Failure is disclosed and saved.",
    parameters: Type.Object(
      {
        objective: Type.Optional(objectiveKeySchema),
        preparationId: Type.Optional(identifier),
        baseRef: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      signal?.throwIfAborted();
      const repo = await getRepo(ctx);
      if (params.objective !== undefined) {
        if (params.preparationId !== undefined || params.baseRef !== undefined)
          throw new Error(
            "An objective is researched at its own base; pass only `objective`",
          );
        const key = requireObjective(repo, params.objective);
        const { research, restored } = await researchObjective(
          snapshotAgent(ctx, repo, signal),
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
            ? `Orca research ${restored ? "restored" : "completed"}`
            : "Orca research unavailable · continue from the idea",
        );
      }
      if (params.preparationId === undefined)
        throw new Error(
          "Name the loaded objective, or a preparationId for the run flow",
        );
      const preparationId = params.preparationId;
      let brief = requirePreparation(repo, preparationId);
      if (preparationLaunch(repo, brief.id))
        throw new Error("Preparation already launched");
      if (brief.research)
        return result(
          { preparation: brief, research: brief.research.detail },
          "Orca research restored",
        );
      const directory = preparationDir(repo, brief.id);
      const owner = acquireOwnership(path.join(directory, "research-owner"));
      const scope = new ExecutionScope(signal);
      researchScopes.add(scope);
      const git = integrationGit({ exec: scopedExec(scope) }, repo.commonDir);
      const branch = params.baseRef ?? defaultBase(worktrees.get()) ?? "HEAD";
      let commit = "";
      let detail = "";
      let status: "completed" | "failed" = "failed";
      const cwd = path.join(repo.root, `orca-research-${id("snapshot")}`);
      // Research runs before any manifest exists, so it takes the configured
      // research model rather than inheriting the session's.
      const research = resolveModels(ctx, repo).models.research;
      try {
        commit = await integrationGit(
          { exec: scopedExec(scope) },
          ctx.cwd,
        ).resolve(branch);
        event(directory, "research-intent", { cwd, branch, commit });
        await git.createWorktree({ path: cwd, detach: true, commit });
        // A read-only agent gets the dependencies but, least privilege, no secrets.
        const provisioning = provisionWarning(
          await provisionWorktree(
            { exec: scopedExec(scope) },
            repo.root,
            cwd,
            "created",
            {
              secrets: false,
              signal: scope.signal,
              onSpawn: (child) =>
                scope.registerChild({
                  kill: child.kill,
                  drain: () => child.exited,
                }),
            },
          ),
        );
        const prompt = provisioning
          ? `${brief.content.outcome}\n\n${provisioning}`
          : brief.content.outcome;
        const output = await withExecutionScope(scope, () =>
          (deps.agent ?? stageRunner(ctx))({
            stage: "research",
            schema: Type.Object({
              currentBehavior: Type.String(),
              decisions: Type.Array(Type.String()),
              tensions: Type.Array(Type.String()),
              unknowns: Type.Array(Type.String()),
            }),
            prompt,
            options: {
              prompt,
              cwd,
              storageRoot: path.join(directory, "agents"),
              ...(research.model === null ? {} : { model: research.model }),
              ...(research.thinking === null
                ? {}
                : { thinking: research.thinking }),
              tools: readTools,
              noExtensions: true,
              approve: true,
            },
          }),
        );
        status = "completed";
        detail = JSON.stringify(output);
        await git.removeWorktree(cwd);
      } catch (error) {
        detail = `Research unavailable: ${errorMessage(error)}. Continue from intent; inspect retained snapshot ${cwd}.`;
      } finally {
        scope.close();
        await scope.drain();
        owner.release();
        researchScopes.delete(scope);
      }
      brief = savePreparation(
        repo,
        brief.content,
        { id: brief.id, revision: brief.revision },
        {
          status,
          branch,
          commit,
          detail,
        },
      );
      // So the interview can mention a missing or stale script early.
      const provisioning = await readinessSummary(pi, repo.root, branch);
      return result(
        { preparation: brief, research: detail, provisioning },
        status === "completed"
          ? "Orca research completed · preparation saved"
          : "Orca research unavailable · preparation saved; continue from your intent",
      );
    },
  });
  pi.registerTool({
    name: "orca_save_preparation",
    label: "Save Orca interview",
    ...toolPresentation("Save Orca interview"),
    description:
      "Save an interview revision for the explicitly targeted preparation. Preserve requirement IDs. Does not create a brief or run.",
    parameters: Type.Object(
      {
        preparationId: identifier,
        revision: Type.Integer({ minimum: 1 }),
        content: contentSchema,
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, _signal, _update, ctx) => {
      const repo = await getRepo(ctx);
      requirePreparation(repo, params.preparationId);
      const preparation = savePreparation(repo, params.content, {
        id: params.preparationId,
        revision: params.revision,
      });
      return result(
        preparation,
        `Orca interview saved · revision ${preparation.revision}`,
      );
    },
  });
  pi.registerTool({
    name: "orca_launch",
    label: "Launch Orca run",
    ...toolPresentation("Launch Orca run"),
    description:
      "Present one human approval binding the saved preparation revision and complete execution settings, then create and activate one run and start execution. Declining leaves preparation unfinished. Repeated delivery reconciles the same launch without restarting it.",
    parameters: Type.Object(
      {
        preparationId: identifier,
        revision: Type.Integer({ minimum: 1 }),
        options: optionsSchema,
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      requireUI(ctx);
      signal?.throwIfAborted();
      const repo = await getRepo(ctx);
      const previous = preparationLaunch(repo, params.preparationId);
      if (previous) {
        if (
          previous.brief.revision !== params.revision ||
          digest(previous.options) !== digest(params.options)
        )
          throw new Error("Launch approval changed");
        const preparation = currentPreparation(repo);
        if (
          preparation?.id !== params.preparationId &&
          activeRun(repo)?.id !== previous.id
        )
          throw new Error(
            "Launch is not selected in this session; use /orca list.",
          );
        selectRun(repo, previous.id);
        if (preparation?.id === params.preparationId)
          selectPreparation(repo, null);
        refresh(repo);
        return result(
          {
            status: "already-created",
            runId: previous.id,
            run: view(previous),
          },
          "Orca run already created · ask to continue if interrupted",
        );
      }
      const preparation = requirePreparation(repo, params.preparationId);
      if (preparation.revision !== params.revision)
        throw new Error("Preparation revision changed");
      if (!preparation.research)
        throw new Error("Research must be attempted before launch");
      const expected = briefDigest(preparation);
      const baseCommit = await preflight(pi, ctx, repo, params.options);
      // Informs the approval; a missing or stale script never blocks launch.
      const fromFile = checkDefaults(repo.root);
      const launch = renderLaunch(
        preparation,
        params.options,
        baseCommit,
        await readinessSummary(pi, repo.root, params.options.baseRef),
        fromFile !== undefined &&
          digest(fromFile.checks) === digest(params.options.checks) &&
          digest(fromFile.finalChecks) === digest(params.options.finalChecks),
      );
      const approved = await approveDocument(
        pi,
        ctx,
        "Launch Orca run",
        launch.summary,
        {
          details: launch.details,
          signal,
          question: "Launch this Orca run?",
          labels: {
            accept: "Approve",
            decline: "Decline",
            details: "Full brief",
          },
        },
      );
      signal?.throwIfAborted();
      if (!approved)
        return result(
          { status: "preparation", reason: "Human declined" },
          "Launch declined · preparation remains unfinished",
        );
      requirePreparation(repo, params.preparationId);
      const manifest = launchPreparation(
        repo,
        preparation.id,
        expected,
        params.options,
        baseCommit,
      );
      selectRun(repo, manifest.id);
      selectPreparation(repo, null);
      refresh(repo);
      try {
        controller.start(ctx, repo, manifest);
      } catch (error) {
        return result(
          { status: "created", runId: manifest.id, error: String(error) },
          "Orca run created; startup failed. Inspect status and ask to continue the same run.",
        );
      }
      return result(
        {
          status: "started",
          runId: manifest.id,
          launchDigest: manifest.launchDigest,
          directory: manifest.directory,
        },
        "Orca run started",
      );
    },
  });
  pi.registerTool({
    name: "orca_objective",
    label: "Orca objective",
    ...toolPresentation("Orca objective"),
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
          params.write ? "Orca objective saved" : digest.split("\n")[0],
        );
      }
      return result(
        { objective: key, [section]: readSection(repo, key, section) },
        params.write ? "Orca objective saved" : `Orca objective · ${section}`,
      );
    },
  });
  pi.registerTool({
    name: "orca_decide",
    label: "Orca decision",
    ...toolPresentation("Orca decision"),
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
  });
  pi.registerTool({
    name: "orca_plan",
    label: "Plan Orca objective",
    ...toolPresentation("Plan Orca objective"),
    description:
      "Run the loaded objective's planning gate: the planner writes phases with dependencies, files and acceptance in a read-only snapshot of the objective branch, validation refusals go back to it once, the plan review gets one final revision for critical or high findings, and the user approves or declines the plan in a dialog. Only an approved plan is installed. Call it when the user says go and no decision is open. Pass `objective`, the loaded objective's key.",
    parameters: Type.Object(
      { objective: objectiveKeySchema },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      requireUI(ctx);
      signal?.throwIfAborted();
      const repo = await getRepo(ctx);
      const key = requireObjective(repo, params.objective);
      const outcome = await plan(ctx, repo, key, signal);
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
  });
  pi.registerTool({
    name: "orca_loop",
    label: "Build Orca objective",
    ...toolPresentation("Orca loop"),
    description:
      "Start the loop on the loaded objective: its pending phases, one after another in file order, in the objective worktree, one commit each on its branch; an interrupted (active) phase resumes first. Stops when none is left, after `until` (a phase id), when a phase blocks, or when stopped. Stop points (a disputed finding, a check failing again, repair rounds spent, a fix that belongs in the plan) are put to the user in pick mode. With `phase` (title, goal, 1–3 acceptance commands), first adds that ad-hoc phase, validated but not confirmed, and runs it without the planner. Refuses without .orca/checks.json, while a decision is open, or while another executor runs. Call it when the user says go on a ready objective, or to resume an active one. Pass `objective`, the loaded objective's key.",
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
        `Orca loop started · ${loop.phases.join(", ") || "final acceptance"}`,
      );
    },
  });
  pi.registerTool({
    name: "orca_stop",
    label: "Stop Orca executor",
    ...toolPresentation("Stop Orca executor"),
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
          ? `No run runs in this session; ${interrupted} was interrupted and /orca run resumes it.`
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
  });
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
          controller.settleIndicator();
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
          "objective",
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
  // A run executes inside this session instance, so a switch, fork, /new or
  // /resume would kill it. Refuse those while one executes; /reload and
  // quitting cannot be refused and still cancel and drain in shutdown.
  const guard = (_event: unknown, ctx: ExtensionContext) => {
    const running = [...controller.active.values()].filter(
      (run) => !run.manifest.objective,
    );
    const building = [...loops.active.values(), ...runs.active.values()];
    if (!running.length && !building.length) return;
    const titles = running
      .map((run) => run.manifest.brief.content.title)
      .join(", ");
    ctx.ui.notify(
      running.length
        ? `Orca run ${titles} is executing here. Wait for it, or stop it with /orca cancel.`
        : `Orca is building ${building.map((executor) => executor.title).join(", ")} here. Wait for it, or stop it with /orca stop.`,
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
