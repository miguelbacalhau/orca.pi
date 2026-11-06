import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { type Exec, ManualRecovery } from "../../core/execution/api.ts";
import {
  type Arrival,
  placeSecrets,
  provisionWarning,
  provisionWorktree,
  removeSecrets,
} from "../../core/provision/api.ts";
import type { WorkflowContext } from "../../core/workflow/api.ts";
import {
  integrationGit,
  type WorktreeSnapshot,
} from "../../core/worktree/api.ts";
import {
  announceWorktreeAdded,
  refreshWorktrees,
} from "../../session/worktrees/api.ts";
import {
  type Command,
  canonicalModel,
  type Stage,
  VERSION,
  validate,
} from "./contracts.ts";
import { agentBrief, agentContext } from "./prompts.ts";
import { readTools, type StageRunner, writeTools } from "./stage-runner.ts";
import { digest, event, events, type Manifest, writeJson } from "./store.ts";

/** What an Orca run's body gets as `wf.host`: the session that started it, for its dialogs and spawns. */
export interface OrcaHost {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
}

export async function validateModels(
  ctx: ExtensionContext,
  manifest: Pick<Manifest, "options">,
): Promise<void> {
  const available = ctx.modelRegistry.getAvailable();
  for (const [stage, choice] of Object.entries(manifest.options.models)) {
    const pinned = canonicalModel(choice.model);
    const model = available.find((m) => `${m.provider}/${m.id}` === pinned);
    if (!model || !(await ctx.modelRegistry.getApiKeyAndHeaders(model)).ok)
      throw new Error(
        `Unavailable pinned ${stage} model/authentication: ${choice.model}`,
      );
  }
}
/** The directory name of a run worktree: `orca-<slug>` for the base, `orca-<slug>-<key>` otherwise. */
export function worktreeName(
  manifest: Pick<Manifest, "options">,
  key: string,
): string {
  const slug = manifest.options.slug;
  return key === "base" ? `orca-${slug}` : `orca-${slug}-${key}`;
}
/**
 * How a stage's prompt is made, stated at every call. A JSON prompt is the
 * agent view of the context, with the approved brief only when `brief` says
 * so: the spec stage, spec review and verification translate or judge
 * against the brief, and every stage after spec review reads the spec
 * alone. A composed prompt is what `compose` writes from the context, and
 * never carries the brief. `mutating` grants the write tools.
 */
export type StagePrompt<C> =
  | { brief: boolean; mutating?: boolean }
  | { compose: (context: C) => string; mutating?: boolean };
export class Runtime {
  readonly git;
  readonly identity: string;
  /** Provisioning failures not yet told to a stage agent, by worktree. */
  private readonly provisioning = new Map<string, string>();
  stageFinished(key: string): boolean {
    return events(this.manifest.directory).some(
      (e) =>
        e.type === "stage-completed" &&
        (e.data as { key?: string }).key === key,
    );
  }
  constructor(
    readonly wf: WorkflowContext<OrcaHost>,
    readonly manifest: Manifest,
    readonly agent: StageRunner,
  ) {
    this.git = integrationGit(wf.exec, manifest.repository);
    this.identity = digest(manifest);
  }
  /**
   * Runs a stage agent as a journaled step whose input is `context`, with
   * the prompt `prompt` describes. Only the context is journaled, so a
   * composed prompt must be a pure function of it, and the approved brief is
   * the manifest's, which never changes.
   */
  async stage<T extends TSchema, C = unknown>(
    stage: Stage,
    key: string,
    cwd: string,
    context: C,
    schema: T,
    prompt: StagePrompt<C>,
  ): Promise<Static<T>> {
    const m = this.manifest;
    const mutating = prompt.mutating ?? false;
    const input = {
      manifest: this.identity,
      cwd,
      context,
      model: m.options.models[stage],
      schema,
    };
    let failure: unknown;
    for (let retry = 0; retry < m.options.agentAttempts; retry++) {
      try {
        return await this.wf.step(
          {
            id: key,
            version: VERSION,
            input: Type.Unknown(),
            output: schema,
            maxAttempts: m.options.agentAttempts,
            recovery: {
              kind: "reconcile",
              reconcile: async (_p, _input, previous) =>
                previous.status === "completed"
                  ? {
                      action: "completed",
                      value: validate(schema, previous.output, key),
                    }
                  : { action: "restart" },
            },
          },
          input,
          async () => {
            event(m.directory, "stage", { key, stage, cwd });
            // The first stage after a failed provisioning hears about it: it
            // may be the agent that fixes the build.
            const provisioning = this.provisioning.get(cwd);
            this.provisioning.delete(cwd);
            const value = validate(
              schema,
              await this.agent({
                stage,
                schema,
                prompt:
                  "compose" in prompt
                    ? [prompt.compose(context), provisioning]
                        .filter((part) => part !== undefined)
                        .join("\n\n")
                    : JSON.stringify({
                        ...(prompt.brief
                          ? { brief: agentBrief(m.brief.content) }
                          : {}),
                        context: agentContext(context),
                        ...(provisioning ? { provisioning } : {}),
                      }),
                context,
                options: {
                  prompt: "",
                  cwd,
                  storageRoot: path.join(m.directory, "agents"),
                  ...m.options.models[stage],
                  tools: mutating ? writeTools : readTools,
                  noExtensions: true,
                  approve: true,
                },
              }),
              key,
            );
            writeJson(
              path.join(
                m.directory,
                mutating
                  ? "plans"
                  : stage === "review"
                    ? "reviews"
                    : "verification",
                `${key.replaceAll("/", "-")}.json`,
              ),
              value,
            );
            event(m.directory, "stage-completed", {
              key,
              digest: digest(value),
            });
            return value;
          },
        );
      } catch (error) {
        failure = error;
        if (
          this.wf.signal.aborted ||
          error instanceof ManualRecovery ||
          String(error).includes("attempt limit")
        )
          throw error;
      }
    }
    throw failure;
  }
  /**
   * Run worktrees sit beside the user's, named after the slug like the Claude
   * plugin's: `orca-<slug>` for the base, `orca-<slug>-<key>` for everything
   * else. Uniqueness comes from launch refusing a slug whose base is still on
   * disk, not from an id in the name.
   */
  worktreePath(key: string): string {
    return path.join(this.manifest.root, worktreeName(this.manifest, key));
  }
  /**
   * Item branches use the neutral `feature/<slug>-<key>` namespace: beside
   * the deliverable, or, in an objective's run, beside the objective's
   * branch rather than its integration branch (`feature/<slug>-P3`).
   */
  branch(key: string): string {
    const base =
      this.manifest.objective?.branch ??
      this.manifest.targetRef.replace(/^refs\/heads\//, "");
    return `${base}-${key}`;
  }
  /**
   * Creates (or, on resume, finds) the run worktree for `key` and
   * provisions it: `created` when this call added it, `reused` when the
   * durable step already had it. Provisioning happens on every call, so a
   * resumed worktree is brought up to date before its next stage.
   */
  async snapshot(
    key: string,
    commit: string,
    branch?: string,
  ): Promise<string> {
    let created = false;
    const cwd = await this.checkout(key, commit, branch, () => {
      created = true;
    });
    if (created) await this.worktreeAdded(key, cwd);
    await this.provision(key, cwd, created ? "created" : "reused");
    return cwd;
  }
  /**
   * Rebuilds the session's worktree read model after the run changed the
   * layout, so the git and orca panels see it without another command
   * running first. A failure is the panels' to catch up on at their next
   * read; it never fails the run.
   */
  async refreshLayout(): Promise<WorktreeSnapshot | undefined> {
    const { pi, ctx } = this.wf.host;
    return refreshWorktrees(pi, ctx.cwd).catch(() => undefined);
  }
  /**
   * A checkout this call created, never a resumed one: the layout is
   * refreshed, and the run's base worktree — the one a user switches into —
   * is announced in git's voice, as `/worktree add` would. Item and
   * verification worktrees stay quiet; the report lists the retained ones.
   */
  private async worktreeAdded(key: string, cwd: string): Promise<void> {
    const snapshot = await this.refreshLayout();
    if (key !== "base") return;
    const entry = snapshot?.entries.find(
      (candidate) => path.resolve(candidate.path) === path.resolve(cwd),
    );
    announceWorktreeAdded(
      this.wf.host.pi,
      entry ?? { name: path.basename(cwd), branch: undefined },
    );
  }
  /**
   * Places `.orca/secrets/` and runs `.orca/setup` in `cwd`. Advisory: the
   * outcome is journaled as a `provision` event, and a failure becomes a
   * `Provisioning:` line in the next stage prompt for that worktree.
   */
  async provision(key: string, cwd: string, arrival: Arrival): Promise<void> {
    const result = await provisionWorktree(
      this.wf.exec,
      this.manifest.root,
      cwd,
      arrival,
      {
        secrets: true,
        signal: this.wf.signal,
        onSpawn: (child) =>
          this.wf.scope?.registerChild({
            kill: child.kill,
            drain: () => child.exited,
          }),
      },
    );
    let warning = provisionWarning(result);
    // A fresh tree must stay clean: an unverified script that rewrites a
    // lockfile or leaves untracked output breaks the commit and integration
    // checks later, so say so now. A reused tree may hold work in progress.
    if (arrival !== "reused" && result.setup.outcome !== "absent") {
      const dirty = await this.git
        .run(["status", "--porcelain", "--untracked-files=all"], cwd)
        .catch(() => "");
      if (dirty !== "")
        warning = `${warning ?? "Provisioning: ok"}; it left the tree dirty (run /orca doctor): ${dirty.split("\n").slice(0, 5).join(", ")}`;
    }
    if (warning) this.provisioning.set(cwd, warning);
    else this.provisioning.delete(cwd);
    if (
      result.setup.outcome === "absent" &&
      !result.secrets?.length &&
      !warning
    )
      return;
    event(this.manifest.directory, "provision", {
      key,
      cwd,
      arrival,
      outcome: result.setup.outcome,
      stamped: result.setup.stamped ?? null,
      rc: result.setup.rc ?? null,
      seconds: result.setup.seconds ?? null,
      secrets: result.secrets ?? [],
      warning: warning ?? null,
    });
  }
  /**
   * Runs `body` with this run's secret links stripped from `cwd`, and places
   * them again afterwards: for a stage that reads adversarial content and
   * needs no credentials.
   */
  async withoutSecrets<T>(cwd: string, body: () => Promise<T>): Promise<T> {
    removeSecrets(this.manifest.root, cwd);
    try {
      return await body();
    } finally {
      await placeSecrets(this.wf.exec, this.manifest.root, cwd).catch(
        (error: unknown) =>
          event(this.manifest.directory, "cleanup-error", {
            cwd,
            error: `secrets placement failed: ${String(error)}`,
          }),
      );
    }
  }
  private async checkout(
    key: string,
    commit: string,
    branch: string | undefined,
    onCreated: () => void,
  ): Promise<string> {
    const directory = this.worktreePath(key);
    return this.wf.step(
      {
        id: `${key}/worktree`,
        version: VERSION,
        input: Type.Unknown(),
        output: Type.String(),
        metadata: Type.Unknown(),
        maxAttempts: 2,
        recovery: {
          kind: "reconcile",
          reconcile: async (_p, _i, previous) => {
            if (fs.existsSync(directory)) {
              const actual = await this.git.run(
                ["rev-parse", "HEAD"],
                directory,
              );
              const ref = await this.git
                .run(["symbolic-ref", "-q", "HEAD"], directory)
                .catch(() => "");
              if (ref !== (branch ? `refs/heads/${branch}` : ""))
                return {
                  action: "manual",
                  reason: `Worktree branch changed: ${directory}`,
                };
              if (!branch && actual !== commit)
                return {
                  action: "manual",
                  reason: `Snapshot commit changed: ${directory}`,
                };
              if (
                branch &&
                actual !== commit &&
                previous.status !== "completed"
              )
                return {
                  action: "manual",
                  reason: `Unexpected setup commit: ${directory}`,
                };
              return { action: "completed", value: directory };
            }
            if (previous.status === "completed")
              return {
                action: "manual",
                reason: `Recorded worktree missing: ${directory}`,
              };
            return { action: "restart" };
          },
        },
      },
      { manifest: this.identity, commit, branch: branch ?? null, directory },
      async (p) => {
        p.intent({ directory, commit, branch: branch ?? null });
        // A directory deleted by hand leaves its branch and a stale registration
        // behind: prune, then resume on the branch instead of colliding on -b.
        const survived =
          branch !== undefined &&
          (await this.git.resolve(`refs/heads/${branch}`).then(
            () => true,
            () => false,
          ));
        if (survived) {
          await this.git.pruneWorktrees();
          await this.git.createWorktree({ path: directory, branch });
        } else
          await this.git.createWorktree(
            branch
              ? { path: directory, newBranch: branch, commit }
              : { path: directory, detach: true, commit },
          );
        const head = survived
          ? await this.git.run(["rev-parse", "HEAD"], directory)
          : commit;
        event(this.manifest.directory, "retained-worktree", {
          key,
          cwd: directory,
          commit: head,
          branch: branch ?? null,
        });
        onCreated();
        return directory;
      },
    );
  }
  async captureTip(key: string): Promise<string> {
    return this.wf.step(
      {
        id: key,
        version: VERSION,
        input: Type.String(),
        output: Type.String(),
        maxAttempts: 2,
        recovery: {
          kind: "reconcile",
          reconcile: async (_p, _i, previous) => {
            if (previous.status !== "completed") return { action: "restart" };
            const commit = validate(Type.String(), previous.output, key);
            await this.git.resolve(commit);
            return { action: "completed", value: commit };
          },
        },
      },
      this.identity,
      () => this.git.resolve(this.manifest.targetRef),
    );
  }
  async commands(
    exec: Exec,
    cwd: string,
    commands: readonly Command[],
    key: string,
  ): Promise<Array<{ id: string; ok: boolean; detail: string }>> {
    const evidence = [];
    for (const command of commands) {
      this.wf.signal.throwIfAborted();
      const result = await exec.exec(command.command, command.args, {
        cwd,
        timeout: command.timeout,
        signal: this.wf.signal,
      });
      evidence.push({
        id: command.id,
        ok: result.code === 0 && !result.killed,
        detail: `${result.stdout}\n${result.stderr}`,
      });
    }
    writeJson(
      path.join(
        this.manifest.directory,
        "verification",
        `${key.replaceAll("/", "-")}.json`,
      ),
      evidence,
    );
    return evidence;
  }
  async verifySnapshot(
    cwd: string,
    commit: string,
    commands: readonly Command[],
    key: string,
  ) {
    const schema = Type.Array(
      Type.Object({
        id: Type.String(),
        ok: Type.Boolean(),
        detail: Type.String(),
      }),
    );
    const tree = await this.git.tree(commit);
    const assertSnapshot = async () => {
      if (!(await this.git.candidateMatches(cwd, commit, tree)))
        throw new ManualRecovery(`Verification snapshot changed: ${cwd}`);
    };
    return this.wf.step(
      {
        id: `${key}/checks`,
        version: VERSION,
        input: Type.Unknown(),
        output: schema,
        maxAttempts: 2,
        recovery: {
          kind: "reconcile",
          reconcile: async (_p, _i, previous) => {
            await assertSnapshot();
            return previous.status === "completed"
              ? {
                  action: "completed",
                  value: validate(schema, previous.output, key),
                }
              : { action: "restart" };
          },
        },
      },
      { manifest: this.identity, cwd, commit, commands },
      async () => {
        await assertSnapshot();
        const bytes = await this.git.trackedDigest(cwd);
        await this.setup(cwd, key);
        let evidence: Static<typeof schema>;
        try {
          evidence = await this.commands(this.wf.exec, cwd, commands, key);
        } finally {
          await this.cleanup(cwd, key);
        }
        await assertSnapshot();
        if ((await this.git.trackedDigest(cwd)) !== bytes)
          throw new ManualRecovery("Verification changed tracked contents");
        return evidence;
      },
    );
  }
  async checks(
    exec: Exec,
    cwd: string,
    commands: readonly Command[],
    key: string,
  ) {
    const evidence = await this.commands(exec, cwd, commands, key);
    if (evidence.some((c) => !c.ok))
      throw new Error(`Checks failed: ${key}; ${JSON.stringify(evidence)}`);
    return evidence;
  }
  async setup(cwd: string, key: string): Promise<void> {
    await this.environment(cwd, key, "setup");
  }
  async cleanup(cwd: string, key: string): Promise<void> {
    await this.environment(cwd, key, "cleanup");
  }
  private async environment(
    cwd: string,
    key: string,
    kind: "setup" | "cleanup",
  ): Promise<void> {
    const commands = this.manifest.options[kind];
    if (!commands.length) return;
    // Launch explicitly requires repeatable setup/cleanup in owned worktrees.
    // Repeating an interrupted verification consumes another persisted attempt.
    await this.wf.step(
      {
        id: `${key}/${kind}`,
        version: VERSION,
        input: Type.Unknown(),
        output: Type.Null(),
        metadata: Type.Unknown(),
        maxAttempts: this.manifest.options.agentAttempts,
        recovery: {
          kind: "reconcile",
          reconcile: async () => ({ action: "restart" }),
        },
      },
      { manifest: this.identity, cwd, commands },
      async (p) => {
        p.intent({ cwd, commands });
        await this.checks({ exec: p.exec }, cwd, commands, `${key}-${kind}`);
        return null;
      },
    );
  }
}
