import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import {
  type CheckEvidence,
  type Exec,
  executeCheck,
  ManualRecovery,
} from "../../core/execution/api.ts";
import {
  type Arrival,
  placeSecrets,
  provisionWarning,
  provisionWorktree,
  removeSecrets,
} from "../../core/provision/api.ts";
import {
  type Availability,
  type Harness,
  harnessAdapter,
} from "../../core/subagents/api.ts";
import type { StepRunner, WorkflowContext } from "../../core/workflow/api.ts";
import { integrationGit, stageAll } from "../../core/worktree/api.ts";
import {
  type Command,
  canonicalModel,
  type Stage,
  type StageConfig,
  stages,
  VERSION,
  validate,
} from "./contracts.ts";
import { withSnapshot } from "./objective-research.ts";
import { agentBrief, agentContext } from "./prompts.ts";
import { readTools, type StageRunner, writeTools } from "./stage-runner.ts";
import type { Repository } from "./store.ts";
import { digest, event, events, type Manifest, writeJson } from "./store.ts";

/** What an Orca run's body gets as `wf.host`: the session that started it, for its dialogs and spawns. */
export interface OrcaHost {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  resume?: boolean;
}

/**
 * The preflight of the rows an attempt froze, or of those among them that
 * `needed` names. A pi row's model must be one the session's registry has
 * and can authenticate. A row on any other harness is checked only for
 * what its adapter needs to launch at all (its executable, version floor
 * and packages): that harness owns its login, so none is inspected here.
 */
export async function validateModels(
  ctx: ExtensionContext,
  manifest: { options: Pick<Manifest["options"], "models"> },
  needed?: readonly Stage[],
): Promise<void> {
  const checked = new Map<Harness, Availability>();
  for (const stage of stages) {
    const choice = manifest.options.models[stage];
    if (!choice || (needed && !needed.includes(stage))) continue;
    if (choice.harness === "pi") {
      const pinned = canonicalModel(choice.model);
      const model = ctx.modelRegistry
        .getAvailable()
        .find((m) => `${m.provider}/${m.id}` === pinned);
      if (!model || !(await ctx.modelRegistry.getApiKeyAndHeaders(model)).ok)
        throw new Error(
          `Unavailable pinned ${stage} model/authentication: ${choice.model}`,
        );
      continue;
    }
    const availability =
      checked.get(choice.harness) ??
      (await harnessAdapter(choice.harness).available(process.env));
    checked.set(choice.harness, availability);
    if (!availability.ok)
      throw new Error(
        `Unavailable ${stage} harness ${choice.harness}: ${availability.reason}`,
      );
  }
}
/** The row `manifest` froze for `stage`; an attempt runs no stage it froze no row for. */
export function frozenRow(manifest: Manifest, stage: Stage): StageConfig {
  const row = manifest.options.models[stage];
  if (!row)
    throw new Error(
      `Attempt ${manifest.id} froze no ${stage} row, so it cannot run that stage`,
    );
  return row;
}
/**
 * How a stage's prompt is made, stated at every call. A JSON prompt is the
 * agent view of the context, with the run's brief (the objective, as
 * `objectiveBrief` frozen it) only when `brief` says so: verification
 * judges the delivery against it, and every other stage reads the spec
 * alone. A composed prompt is what `compose` writes from the context, and
 * never carries the brief. `mutating` grants the write tools.
 */
export type StagePrompt<C> =
  | { brief: boolean; mutating?: boolean }
  | { compose: (context: C) => string; mutating?: boolean };
interface Candidate {
  head: string;
  tree: string;
  bytes: string;
}
export class Runtime {
  /** Only a restart of the already exhausted step may spend a user resume. */
  private resumed = false;
  readonly retry: StepRunner = async (definition, input, run) => {
    const { id, recovery } = definition;
    if (recovery?.kind !== "reconcile")
      throw new Error("Retry requires reconciliation");
    const directory = this.manifest.directory;
    const identity = digest({ input, version: definition.version });
    let ceiling = 2;
    for (const entry of events(directory)) {
      if (entry.type !== "step-resume") continue;
      const grant = entry.data as {
        id: string;
        input: string;
        exhausted: number;
      };
      if (
        grant.id === id &&
        grant.input === identity &&
        grant.exhausted === ceiling
      )
        ceiling += 2;
    }
    let invoked = 0;
    for (;;) {
      let attempt = 0;
      try {
        return await this.wf.step(
          {
            ...definition,
            maxAttempts: Number.MAX_SAFE_INTEGER,
            recovery: {
              kind: "reconcile",
              reconcile: async (ctx, values, previous) => {
                const result = await recovery.reconcile(ctx, values, previous);
                if (result.action !== "restart") return result;
                if (
                  previous.attempt === ceiling &&
                  !invoked &&
                  !this.resumed &&
                  this.wf.host.resume
                ) {
                  event(directory, "step-resume", {
                    id,
                    input: identity,
                    exhausted: ceiling,
                  });
                  ceiling += 2;
                }
                this.resumed = true;
                if (previous.attempt >= ceiling)
                  return {
                    action: "manual",
                    reason: `Attempt limit reached for ${id}. Run /obj loop to retry this step.`,
                  };
                return result;
              },
            },
          },
          input,
          async (ctx, values) => {
            attempt = ctx.attempt;
            invoked++;
            return run(ctx, values);
          },
        );
      } catch (error) {
        if (
          !attempt ||
          attempt >= ceiling ||
          this.wf.signal.aborted ||
          error instanceof ManualRecovery ||
          (error instanceof Error && error.name === "AbortError")
        )
          throw error;
        const wait = 500;
        const at = new Date(Date.now() + wait).toISOString();
        event(directory, "step-retry", { id, attempt, at });
        this.wf.host.ctx.ui.setStatus?.("orca", `${id} retry at ${at}`);
        await delay(wait, undefined, { signal: this.wf.signal });
      }
    }
  };

  async checkPartial(cwd: string, key: string) {
    const previous = events(this.manifest.directory).findLast(
      (e) =>
        e.type === "partial-work" && (e.data as { key: string }).key === key,
    )?.data as { identity: string } | undefined;
    if (previous && previous.identity !== (await this.git.workDigest(cwd)))
      throw new ManualRecovery(
        "Edits changed after the interrupted writer. Inspect git status and restore the partial work before /obj loop.",
      );
    return previous !== undefined;
  }

  async candidate(
    id: string,
    cwd: string,
    head: string,
    final = false,
  ): Promise<Candidate> {
    const directory = this.manifest.directory;
    const prior = events(directory).find(
      (e) => e.type === "candidate" && (e.data as { id: string }).id === id,
    )?.data as Candidate | undefined;
    if (prior) {
      await this.assertCandidate(cwd, prior);
      return prior;
    }
    if (
      (await this.git.run(["rev-parse", "HEAD"], cwd)) !== head ||
      (final && !(await this.git.clean(cwd)))
    )
      throw new ManualRecovery("Candidate changed before checks");
    if (!final) await stageAll(this.wf.exec, cwd, true);
    const candidate = {
      id,
      head,
      tree: await this.git.run(["write-tree"], cwd),
      bytes: await this.git.trackedDigest(cwd),
    };
    event(directory, "candidate", candidate);
    await this.assertCandidate(cwd, candidate);
    return candidate;
  }
  async assertCandidate(cwd: string, candidate: Candidate, command = "Check") {
    const git = this.git;
    const extra = await git.run(
      ["ls-files", "--others", "--exclude-standard"],
      cwd,
    );
    const diff = await git.run(
      ["diff", "--name-only", candidate.tree, "--"],
      cwd,
    );
    if (
      extra ||
      diff ||
      (await git.run(["rev-parse", "HEAD"], cwd)) !== candidate.head ||
      (await git.run(["write-tree"], cwd)) !== candidate.tree ||
      (await git.trackedDigest(cwd)) !== candidate.bytes
    )
      throw new ManualRecovery(
        `${command}: candidate changed (${extra || diff || "HEAD, index or tracked contents"}). Inspect and restore the checked state, then /obj loop.`,
      );
  }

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
    /** The objective the attempt belongs to, named on its agents' recordings. */
    readonly objective?: string,
  ) {
    this.git = integrationGit(wf.exec, manifest.repository);
    this.identity = digest(manifest);
  }
  /**
   * Runs a stage agent as a journaled step whose input is `context`, with
   * the prompt `prompt` describes. Only the context is journaled, so a
   * composed prompt must be a pure function of it and of what the journal
   * already holds for good (a loop's rulings, which a review's prompt marks
   * as settled), and the brief is the manifest's, which never changes.
   */
  async stage<T extends TSchema, C = unknown>(
    stage: Exclude<Stage, "spec">,
    key: string,
    cwd: string,
    context: C,
    schema: T,
    prompt: StagePrompt<C>,
  ): Promise<Static<T>> {
    const m = this.manifest;
    const mutating = prompt.mutating ?? false;
    const row = frozenRow(m, stage);
    const input = {
      manifest: this.identity,
      cwd,
      context,
      model: row,
      schema,
    };
    return this.retry(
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
        if ((await this.git.run(["rev-parse", "HEAD"], cwd)) !== m.baseCommit)
          throw new ManualRecovery(
            "The objective HEAD changed. Inspect it before resuming.",
          );
        if (!mutating && (stage === "review" || stage === "verify")) {
          const checked = events(m.directory).findLast(
            (e) => e.type === "candidate",
          )?.data as Candidate | undefined;
          if (checked) await this.assertCandidate(cwd, checked, stage);
        }
        const continuing = mutating && (await this.checkPartial(cwd, key));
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
                ? [
                    prompt.compose(context),
                    provisioning,
                    continuing
                      ? "Continue partial work. Inspect git status and git diff HEAD before editing. Preserve existing changes."
                      : undefined,
                  ]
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
              subject: {
                ...(this.objective === undefined
                  ? {}
                  : { objective: this.objective }),
                attempt: m.id,
                phase: key.split("/")[0] ?? key,
              },
              // The whole frozen choice: harness, model and thinking level.
              ...row,
              tools: mutating ? writeTools : readTools,
              noExtensions: true,
              approve: true,
            },
          }).catch(async (error) => {
            if (mutating) {
              const git = integrationGit(this.wf.host.pi, cwd);
              event(m.directory, "partial-work", {
                key,
                identity: await git.workDigest(cwd),
              });
            }
            throw error;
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
  async commands(
    exec: Exec,
    cwd: string,
    commands: readonly Command[],
    key: string,
    candidate?: Candidate,
  ): Promise<CheckEvidence[]> {
    const evidence: CheckEvidence[] = [];
    const root = path.join(this.manifest.directory, "verification");
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, key.replaceAll("/", "-"));
    if (candidate) await this.assertCandidate(cwd, candidate);
    for (const command of commands) {
      const output = fs.mkdtempSync(`${file}-${command.id}-`);
      evidence.push(
        await executeCheck(
          exec,
          cwd,
          command,
          output,
          this.wf.signal,
          async () => {
            if (candidate)
              await this.assertCandidate(cwd, candidate, command.id);
          },
        ),
      );
      if (fs.readdirSync(output).length)
        event(this.manifest.directory, "check-output", {
          check: command.id,
          directory: output,
        });
      writeJson(`${file}.json`, evidence);
    }
    return evidence;
  }

  /**
   * Compare at the objective base, never a later phase's parent. `phase` is
   * what the comparison is made for, named on its reviewer's recording.
   */
  async matchesBase(
    repo: Repository,
    key: string,
    base: string,
    command: Command,
    current: CheckEvidence,
    phase: string,
  ): Promise<boolean> {
    if (current.ok || current.killed || [126, 127].includes(current.code))
      return false;
    const file = path.join(
      this.manifest.directory,
      "verification",
      `comparison-${digest({ base, command, current })}.json`,
    );
    if (fs.existsSync(file))
      return JSON.parse(fs.readFileSync(file, "utf8")).same === true;
    const { signal, host, exec } = this.wf;
    for (let i = 0; i < 2; i++) {
      signal.throwIfAborted();
      try {
        const proof = await withSnapshot(
          {
            exec,
            repo,
            ctx: host.ctx,
            signal,
            agent: this.agent,
            scopes: new Set(),
            attempt: { id: this.manifest.id, phase },
            // The reviewer this attempt froze, not the one configured now.
            rows: this.manifest.options.models,
          },
          key,
          base,
          "baseline",
          async (snapshot) => {
            if (snapshot.provisioning) throw new Error(snapshot.provisioning);
            const [original] = await this.commands(
              exec,
              snapshot.cwd,
              [command],
              `base-${command.id}`,
            );
            // Output differs between runs and checkouts (timings, paths), so the
            // reviewer compares the failures. A base that passes proves nothing.
            if (
              original.ok ||
              original.killed ||
              [126, 127].includes(original.code)
            )
              return {
                original,
                same: false,
                reason: "The check does not fail the same way at the base",
              };
            const review = await snapshot.ask(
              "review",
              "review",
              JSON.stringify({
                instruction:
                  "Compare the failing command at the objective base with its candidate failure. Ignore timings, paths, ordering and other run-to-run noise. Return same only when every failure in the candidate output is also present at the base; any additional failure means not same. Explain why.",
                base,
                command,
                original,
                current,
              }),
              Type.Object({
                same: Type.Boolean(),
                reason: Type.String({ minLength: 1 }),
              }),
            );
            return { original, ...review };
          },
        );
        writeJson(file, { base, command, current, ...proof });
        return proof.same;
      } catch (error) {
        signal.throwIfAborted();
        if (i === 1) {
          writeJson(file, {
            base,
            command,
            current,
            same: false,
            reason: String(error),
          });
          host.ctx.ui.notify(
            `Baseline unproven for ${command.id}: ${String(error)}. Check remains required.`,
            "warning",
          );
        }
      }
    }
    return false;
  }
}
