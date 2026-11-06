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
import { worktrees } from "../../session/worktrees/api.ts";
import { approveDocument, registerDocuments } from "./approval.ts";
import { checkDefaults } from "./checks.ts";
import { createOrcaCommand, requireUI, runSummary } from "./commands.ts";
import { availableModels, defaultBase, resolveModels } from "./config.ts";
import {
  type Brief,
  type Command,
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
import { ORCA, ORCA_NOTICE } from "./notice.ts";
import { orcaPullRequestContext } from "./pull-request.ts";
import { pendingResolutions } from "./resolution.ts";
import { validateModels, worktreeName } from "./runtime.ts";
import {
  activeRun,
  clearSelection,
  currentPreparation,
  requirePreparation,
  selectedRunProblem,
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
      if (activeRun(repo)?.id === manifest.id) discussResolution(ctx, repo);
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
  const contextMessage = (
    ctx: ExtensionContext,
    repo: Repository,
    request: string,
    summary = "Context loaded",
  ) => {
    const instructions = fs.readFileSync(
      new URL("./conversation.md", import.meta.url),
      "utf8",
    );
    return {
      customType: "orca:context",
      content: `${instructions.trim()}\n\n## Conversation context\n\n${JSON.stringify({ request, capturedAt: new Date().toISOString(), ...snapshot(ctx, repo) }, null, 2)}`,
      display: true,
      details: { summary, request },
    };
  };
  const loadContext = (
    ctx: ExtensionContext,
    repo: Repository,
    request: string,
    triggerTurn: boolean,
    summary?: string,
  ) =>
    pi.sendMessage(contextMessage(ctx, repo, request, summary), {
      triggerTurn,
      deliverAs: "followUp",
    });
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
      "Orca: :orca [new|list|status|retry|cancel|archive|init|doctor|config] …",
    verbs: { names: orca.verbs },
  });
  pi.registerTool({
    name: "orca_run",
    label: "Manage Orca run",
    ...toolPresentation("Orca run"),
    description:
      "Inspect, continue/recover, or cancel the active run by exact ID. Continuation requires the user's instruction and preserves saved settings and recovery checks. Select runs with /orca list.",
    parameters: Type.Object(
      {
        runId: identifier,
        action: Type.Union([
          Type.Literal("status"),
          Type.Literal("continue"),
          Type.Literal("cancel"),
        ]),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      signal?.throwIfAborted();
      const repo = await getRepo(ctx);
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
      "Run a research agent for codebase questions or an independent audit agent for spec/plan coverage. Use automatically when evidence is insufficient to explain a pending blocker or recommend corrections. Saves findings without resuming execution or approving a correction.",
    parameters: Type.Object(
      {
        runId: identifier,
        requestId: identifier,
        requestDigest: Type.String({ minLength: 1 }),
        kind: Type.Union([Type.Literal("research"), Type.Literal("audit")]),
        question: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      const repo = await getRepo(ctx);
      const manifest = activeRun(repo);
      if (!manifest || manifest.id !== params.runId)
        throw new Error("Run is not active. Select it with /orca list.");
      const investigation = await investigateResolution(
        ctx,
        repo,
        manifest,
        params,
        deps.agent ?? stageRunner(ctx),
        researchScopes,
        signal,
      );
      return result(
        investigation,
        `Orca ${params.kind} ${investigation.status} · findings saved`,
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
      "Reload the active run, current preparation, model defaults and limits. Does not discover ideas or queued briefs, select work, or start execution.",
    parameters: Type.Object({}),
    execute: async (_id, _params, _signal, _update, ctx) =>
      result(snapshot(ctx, await getRepo(ctx)), "Orca context refreshed"),
  });
  pi.registerTool({
    name: "orca_research",
    label: "Research Orca preparation",
    ...toolPresentation("Research Orca preparation"),
    description:
      "Research the explicitly targeted preparation in an isolated recorded repository snapshot before interviewing. Failure is disclosed and saved; no brief or run is created.",
    parameters: Type.Object(
      { preparationId: identifier, baseRef: Type.Optional(Type.String()) },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      signal?.throwIfAborted();
      const repo = await getRepo(ctx);
      let brief = requirePreparation(repo, params.preparationId);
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
  pi.on("session_start", async (_event, ctx) => {
    if (refreshTimer) clearInterval(refreshTimer);
    currentRepo = undefined;
    currentCtx = ctx;
    // Selection lives as long as this session instance: nothing is restored.
    clearSelection();
    published = undefined;
    progress.set([]);
    ctx.ui.setStatus("orca", undefined);
    try {
      const repo = await getRepo(ctx);
      let unavailable = false;
      const tick = () => {
        try {
          refresh(repo);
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
    } catch (error) {
      // An ordinary checkout is simply not Orca's place; say nothing there.
      if (error instanceof NotBareLayout) return;
      ctx.ui.notify(`Orca context unavailable: ${errorMessage(error)}`, "info");
    }
  });
  const stop = async () => {
    if (refreshTimer) clearInterval(refreshTimer);
    for (const scope of researchScopes) scope.cancel();
    await controller.stopAll();
    await Promise.all([...researchScopes].map((scope) => scope.drain()));
  };
  // A run executes inside this session instance, so a switch, fork, /new or
  // /resume would kill it. Refuse those while one executes; /reload and
  // quitting cannot be refused and still cancel and drain in shutdown.
  const guard = (_event: unknown, ctx: ExtensionContext) => {
    const running = [...controller.active.values()];
    if (!running.length) return;
    const titles = running
      .map((run) => run.manifest.brief.content.title)
      .join(", ");
    ctx.ui.notify(
      `Orca run ${titles} is executing here. Wait for it, or stop it with /orca cancel.`,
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
