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
} from "../../core/execution/api.ts";
import {
  registerAgentStorage,
  withExecutionScope,
} from "../../core/subagents/api.ts";
import { integrationGit } from "../../core/worktree/api.ts";
import { approveDocument } from "./approval.ts";
import {
  contentSchema,
  identifier,
  optionsSchema,
  type RunOptions,
  unique,
  validate,
} from "./contracts.ts";
import {
  type ControllerDeps,
  FeatureController,
  progress,
  renderReport,
  reportSchema,
} from "./controller.ts";
import { validateModels } from "./runtime.ts";
import { readTools, stageRunner } from "./stage-runner.ts";
import {
  approveBrief,
  atomicText,
  briefDigest,
  briefDir,
  briefs,
  digest,
  directories,
  event,
  id,
  loadBrief,
  loadManifest,
  manifests,
  type Repository,
  readJson,
  renderBrief,
  repository,
  requestCancellation,
  reserveRun,
  saveDraft,
  view,
} from "./store.ts";

const result = (value: unknown, summary: string) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  details: { summary },
});

function toolPresentation(
  label: string,
): Pick<ToolDefinition, "renderCall" | "renderResult"> {
  return {
    renderCall: (_args, theme) =>
      new Text(theme.fg("toolTitle", theme.bold(label)), 0, 0),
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

function runSummary(run: ReturnType<typeof view>): string {
  const outcome = run.outcome as { status?: string } | undefined;
  const statuses: Record<string, string> = {
    finished: `Feature ${outcome?.status ?? "finished"}`,
    "awaiting-resolution": "Feature needs your input",
    "running-recently-observed": "Feature running",
    "owned-or-uncertain": "Feature ownership needs checking",
    interrupted: "Feature interrupted",
  };
  const cancellation: Record<string, string> = {
    requested: "Cancellation requested; awaiting acknowledgment and drain",
    cancelling: "Cancelling; waiting for work to drain",
    drained: "Work drained",
  };
  return [
    `${statuses[run.status]} · ${run.phase}`,
    cancellation[run.cancellation],
    ...run.resolutions.map((resolution) => resolution.reason),
  ]
    .filter(Boolean)
    .join("\n");
}
function requireUI(ctx: ExtensionContext): void {
  if (!ctx.hasUI)
    throw new Error(
      "Feature approval requires an extension-owned interactive UI",
    );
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

/** Registers the user conversation and typed durable actions; scheduling stays in the controller. */
export default function featureExtension(
  pi: ExtensionAPI,
  deps: ControllerDeps = {},
): void {
  const controller = new FeatureController(pi, deps);
  const researchScopes = new Set<ExecutionScope>();
  let currentRepo: Repository | undefined;
  const unregister = registerAgentStorage(() => {
    const repo = currentRepo;
    if (!repo) return [];
    return ["briefs", "runs"].flatMap((kind) =>
      directories(path.join(repo.storage, kind)).map((key) =>
        path.join(repo.storage, kind, key, "agents"),
      ),
    );
  });
  const discover = async (ctx: ExtensionContext) => {
    const repo = await repository(pi, ctx.cwd);
    currentRepo = repo;
    const runs = manifests(repo).map(view);
    try {
      progress.set(runs);
    } catch {
      /* UI observers only */
    }
    return {
      repository: repo,
      runs,
      briefs: briefs(repo).map((brief) => ({
        ...brief,
        status: brief.reservation
          ? "reserved"
          : brief.approval?.digest === briefDigest(brief)
            ? "queued"
            : "draft",
      })),
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
      thinking: ctx.thinkingLevel,
      defaults: {
        concurrency: 2,
        repairRounds: 2,
        agentAttempts: 2,
        publicationAttempts: 2,
      },
    };
  };
  pi.registerMessageRenderer<{ runs: number; briefs: number }>(
    "orca:feature-context",
    (message, _options, theme) =>
      new Text(
        theme.fg(
          "muted",
          `Feature context loaded · ${message.details?.runs ?? 0} runs · ${message.details?.briefs ?? 0} briefs`,
        ),
        0,
        0,
      ),
  );
  pi.registerCommand("feature", {
    description:
      "Manage feature runs or research a new idea in the main conversation",
    handler: async (args, ctx) => {
      const snapshot = await discover(ctx);
      const instructions = fs.readFileSync(
        new URL("./conversation.md", import.meta.url),
        "utf8",
      );
      pi.sendMessage(
        {
          customType: "orca:feature-context",
          content: `${instructions.trim()}\n\n## Current request and repository snapshot\n\n${JSON.stringify({ request: args.trim(), capturedAt: new Date().toISOString(), ...snapshot }, null, 2)}`,
          display: true,
          details: {
            runs: snapshot.runs.length,
            briefs: snapshot.briefs.length,
          },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    },
  });
  pi.registerTool({
    name: "feature_run",
    label: "Manage feature run",
    ...toolPresentation("Feature run"),
    description:
      "Inspect, continue/recover, or cancel the user's selected existing run. Reloads durable state; continuation preserves approved settings and all recovery checks. Use only after the user has chosen the action and run.",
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
      const repo = await repository(pi, ctx.cwd);
      currentRepo = repo;
      const manifest = loadManifest(repo, params.runId);
      if (params.action === "continue") {
        requireUI(ctx);
        signal?.throwIfAborted();
        const active = controller.start(ctx, repo, manifest);
        return result(
          {
            status: "started",
            runId: active.manifest.id,
            directory: manifest.directory,
          },
          "Feature run started",
        );
      }
      if (params.action === "cancel") {
        const message = requestCancellation(manifest);
        return result(
          {
            message,
            run: view(manifest),
          },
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
          renderReport(report),
        );
      const run = view(manifest);
      return result({ run, report }, runSummary(run));
    },
  });
  pi.registerTool({
    name: "feature_discover",
    label: "Discover features",
    ...toolPresentation("Discover features"),
    description:
      "Read durable drafts, queued briefs, run progress and model defaults from this shared repository.",
    parameters: Type.Object({}),
    execute: async (_id, _params, _signal, _update, ctx) => {
      const snapshot = await discover(ctx);
      return result(
        snapshot,
        `Found ${snapshot.runs.length} runs · ${snapshot.briefs.length} briefs`,
      );
    },
  });
  pi.registerTool({
    name: "feature_research",
    label: "Research feature",
    ...toolPresentation("Research feature"),
    description:
      "Create an interview draft and research an isolated recorded commit before substantive interviewing. Research failure is non-fatal and disclosed.",
    parameters: Type.Object({
      idea: Type.String({ minLength: 1 }),
      baseRef: Type.Optional(Type.String()),
    }),
    execute: async (_id, params, signal, _update, ctx) => {
      const repo = await repository(pi, ctx.cwd);
      currentRepo = repo;
      let brief = saveDraft(repo, {
        title: params.idea,
        outcome: params.idea,
        requirements: [{ id: "R1", text: params.idea }],
        nonGoals: [],
        direction: [],
        inputs: [],
        outputs: [],
        constraints: [],
        doubtRule: "prefer-smaller-scope",
        checkpoint: "straight-through",
      });
      const directory = briefDir(repo, brief.id);
      const owner = acquireOwnership(path.join(directory, "research-owner"));
      const scope = new ExecutionScope(owner, signal);
      researchScopes.add(scope);
      const git = integrationGit({ exec: scopedExec(scope) }, repo.commonDir);
      const branch = params.baseRef ?? "HEAD";
      let commit = "";
      let detail = "";
      let status: "completed" | "failed" = "failed";
      const cwd = path.join(repo.root, `orca-research-${id("snapshot")}`);
      try {
        commit = await integrationGit(
          { exec: scopedExec(scope) },
          ctx.cwd,
        ).resolve(branch);
        event(directory, "research-intent", { cwd, branch, commit });
        await git.run(["worktree", "add", "--detach", cwd, commit]);
        const output = await withExecutionScope(scope, () =>
          (deps.agent ?? stageRunner(ctx))({
            stage: "research",
            schema: Type.Object({
              currentBehavior: Type.String(),
              decisions: Type.Array(Type.String()),
              tensions: Type.Array(Type.String()),
              unknowns: Type.Array(Type.String()),
            }),
            prompt: params.idea,
            options: {
              prompt: params.idea,
              cwd,
              storageRoot: path.join(directory, "agents"),
              tools: readTools,
              noExtensions: true,
              approve: true,
            },
          }),
        );
        status = "completed";
        detail = JSON.stringify(output);
        await git.run(["worktree", "remove", cwd]);
      } catch (error) {
        detail = `Research unavailable: ${String(error)}. Continue from intent; inspect retained snapshot ${cwd}.`;
      } finally {
        scope.close();
        await scope.drain();
        owner.release();
        researchScopes.delete(scope);
      }
      brief = saveDraft(
        repo,
        brief.content,
        { id: brief.id, revision: brief.revision },
        {
          status,
          branch,
          commit,
          detail:
            status === "completed"
              ? "Research completed; interview conclusions must become explicit brief decisions."
              : detail,
        },
      );
      return result(
        { brief, research: detail },
        status === "completed"
          ? "Feature research completed · draft saved"
          : "Feature research unavailable · draft saved; continue from your intent",
      );
    },
  });
  pi.registerTool({
    name: "feature_save_draft",
    label: "Save feature draft",
    ...toolPresentation("Save feature draft"),
    description:
      "Save a new brief revision with stable requirement IDs. Every edit invalidates earlier approval; drafts never launch agents.",
    parameters: Type.Object({
      content: contentSchema,
      existing: Type.Optional(
        Type.Object({ id: identifier, revision: Type.Integer({ minimum: 1 }) }),
      ),
    }),
    execute: async (_id, params, _signal, _update, ctx) => {
      const brief = saveDraft(
        await repository(pi, ctx.cwd),
        params.content,
        params.existing,
      );
      return result(brief, `Feature draft saved · revision ${brief.revision}`);
    },
  });
  pi.registerTool({
    name: "feature_approve",
    label: "Approve or launch feature",
    ...toolPresentation("Approve feature"),
    description:
      "Present the exact saved brief to the human. Queueing requires brief approval and runs no agents; run-now combines brief and immutable launch-option approval into one dialog. No model-supplied approval is accepted.",
    parameters: Type.Object(
      {
        briefId: identifier,
        revision: Type.Integer({ minimum: 1 }),
        action: Type.Union([Type.Literal("queue"), Type.Literal("run")]),
        options: Type.Optional(optionsSchema),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      requireUI(ctx);
      const repo = await repository(pi, ctx.cwd);
      const brief = loadBrief(repo, params.briefId);
      if (brief.revision !== params.revision || brief.reservation)
        throw new Error("Brief revision changed or already reserved");
      const expected = briefDigest(brief);
      if (params.action === "queue" && brief.approval?.digest === expected)
        return result({ status: "queued", brief }, "Feature brief queued");
      let baseCommit: string | undefined;
      if (params.action === "run") {
        if (!params.options)
          throw new Error("Run options are required for execution");
        baseCommit = await preflight(pi, ctx, repo, params.options);
      }
      const approved = await approveDocument(
        ctx,
        params.action === "queue"
          ? "Approve and queue brief"
          : "Approve and run feature",
        `${renderBrief(brief)}\n${params.action === "run" ? `Base: ${params.options?.baseRef} (${baseCommit})\n${JSON.stringify(params.options, null, 2)}\nResearch is ${brief.research?.commit === baseCommit ? "at this base" : "stale or unavailable; spec will explore afresh"}.\nExecution uses isolated trusted Pi children. Do not check out/register the deliverable using external Git clients until execution drains. Project setup/cleanup commands must be repeatable in owned worktrees; checks and cleanup must keep verification candidates unchanged and keep credentials outside artifacts.` : "The brief will remain queued; no spec or implementation agents run."}`,
        { signal },
      );
      signal?.throwIfAborted();
      if (!approved)
        return result(
          { status: "draft", reason: "Human declined" },
          "Approval declined · brief remains a draft",
        );
      const current = approveBrief(repo, brief.id, expected);
      if (params.action === "queue")
        return result(
          { status: "queued", brief: current },
          "Feature brief queued",
        );
      if (!params.options || !baseCommit)
        throw new Error("Missing confirmed execution configuration");
      const manifest = reserveRun(repo, current, params.options, baseCommit);
      const active = controller.start(ctx, repo, manifest);
      return result(
        {
          status: "started",
          runId: active.manifest.id,
          launchDigest: digest({
            brief: expected,
            options: params.options,
            baseCommit,
          }),
          directory: manifest.directory,
        },
        "Feature run started",
      );
    },
  });
  pi.on("session_start", async (_event, ctx) => {
    try {
      await discover(ctx);
    } catch (error) {
      if (
        String(error).includes("Corrupt") ||
        String(error).includes("Truncated")
      )
        ctx.ui.notify(String(error), "error");
    }
  });
  const stop = async () => {
    for (const scope of researchScopes) scope.cancel();
    await controller.stopAll();
    await Promise.all([...researchScopes].map((scope) => scope.drain()));
  };
  pi.on("session_before_switch", stop);
  pi.on("session_before_fork", stop);
  pi.on("session_shutdown", async () => {
    await stop();
    unregister();
  });
}
