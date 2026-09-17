import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  acquireOwnership,
  ExecutionScope,
  scopedExec,
} from "../../core/execution/api.ts";
import { pick } from "../../core/picker/api.ts";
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

const result = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  details: {},
});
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
  const enter = (idea: string) =>
    pi.sendUserMessage(`/skill:feature ${idea}`, {
      expandPromptTemplates: true,
      deliverAs: "followUp",
    });
  pi.registerCommand("feature", {
    description:
      "Research, queue, run, inspect, resume or cancel an approved feature",
    handler: async (args, ctx) => {
      const [command, key] = args.trim().split(/\s+/);
      if (["status", "resume", "cancel"].includes(command)) {
        const repo = await repository(pi, ctx.cwd);
        const runs = manifests(repo);
        const chosen =
          key ??
          (runs.length === 1
            ? runs[0].id
            : (
                await pick(ctx, {
                  title: `Feature ${command}`,
                  options: runs.map((run) => ({
                    value: run.id,
                    label: run.id,
                    description: view(run).status,
                  })),
                })
              )?.value);
        if (!chosen) return;
        const manifest = loadManifest(repo, chosen);
        if (command === "cancel")
          ctx.ui.notify(requestCancellation(manifest), "info");
        else if (command === "resume") {
          const run = controller.start(ctx, repo, manifest);
          ctx.ui.notify(
            `Resuming ${run.manifest.id} with its pinned configuration`,
            "info",
          );
        } else {
          const file = path.join(manifest.directory, "report.json");
          if (fs.existsSync(file))
            atomicText(
              path.join(manifest.directory, "report.md"),
              renderReport(readJson(file, reportSchema)),
            );
          ctx.ui.notify(JSON.stringify(view(manifest), null, 2), "info");
        }
        return;
      }
      if (args.trim() && command !== "briefs") {
        enter(args.trim());
        return;
      }
      const found = await discover(ctx);
      const choices = [
        ...(command === "briefs"
          ? []
          : found.runs
              .filter((run) => run.status !== "finished")
              .sort(
                (a, b) =>
                  Number(b.status === "interrupted") -
                  Number(a.status === "interrupted"),
              )
              .map((run) => ({
                value: `run:${run.id}`,
                label: run.id,
                description: run.status,
              }))),
        ...found.briefs
          .filter((brief) => brief.status !== "reserved")
          .sort(
            (a, b) =>
              Number(b.status === "queued") - Number(a.status === "queued"),
          )
          .map((brief) => ({
            value: `brief:${brief.id}`,
            label: brief.content.title,
            description: `${brief.status} · ${brief.updatedAt}`,
          })),
        {
          value: "new",
          label: "Start a new idea",
          description: "Research and interview",
        },
      ];
      const selected = await pick(ctx, {
        title: "Feature workflow",
        options: choices,
      });
      if (!selected) return;
      if (selected.value.startsWith("run:")) {
        ctx.ui.notify(
          JSON.stringify(
            found.runs.find((run) => run.id === selected.value.slice(4)),
            null,
            2,
          ),
          "info",
        );
        ctx.ui.notify(
          `Use /feature resume ${selected.value.slice(4)} or /feature cancel ${selected.value.slice(4)}`,
          "info",
        );
      } else if (selected.value.startsWith("brief:"))
        enter(
          `Continue saved brief ${selected.value.slice(6)}. Use feature_discover to read the exact revision and restate its age and research commit before any execution.`,
        );
      else {
        const idea = await ctx.ui.input("Feature idea");
        if (idea?.trim()) enter(idea);
      }
    },
  });
  pi.registerTool({
    name: "feature_discover",
    label: "Discover features",
    description:
      "Read durable drafts, queued briefs, run progress and model defaults from this shared repository.",
    parameters: Type.Object({}),
    execute: async (_id, _params, _signal, _update, ctx) =>
      result(await discover(ctx)),
  });
  pi.registerTool({
    name: "feature_research",
    label: "Research feature",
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
      return result({ brief, research: detail });
    },
  });
  pi.registerTool({
    name: "feature_save_draft",
    label: "Save feature draft",
    description:
      "Save a new brief revision with stable requirement IDs. Every edit invalidates earlier approval; drafts never launch agents.",
    parameters: Type.Object({
      content: contentSchema,
      existing: Type.Optional(
        Type.Object({ id: identifier, revision: Type.Integer({ minimum: 1 }) }),
      ),
    }),
    execute: async (_id, params, _signal, _update, ctx) =>
      result(
        saveDraft(
          await repository(pi, ctx.cwd),
          params.content,
          params.existing,
        ),
      ),
  });
  pi.registerTool({
    name: "feature_approve",
    label: "Approve or launch feature",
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
        return result({ status: "queued", brief });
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
        return result({ status: "draft", reason: "Human declined" });
      const current = approveBrief(repo, brief.id, expected);
      if (params.action === "queue")
        return result({ status: "queued", brief: current });
      if (!params.options || !baseCommit)
        throw new Error("Missing confirmed execution configuration");
      const manifest = reserveRun(repo, current, params.options, baseCommit);
      const active = controller.start(ctx, repo, manifest);
      return result({
        status: "started",
        runId: active.manifest.id,
        launchDigest: digest({
          brief: expected,
          options: params.options,
          baseCommit,
        }),
        directory: manifest.directory,
      });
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
