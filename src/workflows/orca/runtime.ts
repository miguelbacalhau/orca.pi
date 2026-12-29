import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { inspectionTools } from "../../agents/instructions.ts";
import {
  type CheckEvidence,
  type Exec,
  executeCheck,
  ManualRecovery,
  scopedExec,
  withExecutionScope,
} from "../../core/execution/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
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
  piOutage,
  type SpawnOptions,
} from "../../core/subagents/api.ts";
import type { StepRunner, WorkflowContext } from "../../core/workflow/api.ts";
import { integrationGit, stageAll } from "../../core/worktree/api.ts";
import { logs } from "../../session/agents/api.ts";
import { endTurn, takeCheckSlot } from "./check-slot.ts";
import {
  type Command,
  canonicalModel,
  type Stage,
  type StageConfig,
  stages,
  VERSION,
  validate,
} from "./contracts.ts";
import { takeHealthNotes, withHealthNotes } from "./health-notes.ts";
import { noteSetupFailure } from "./health-provision.ts";
import { healthDir, type Noticed, noteHealth } from "./health-store.ts";
import { objNotice } from "./notice.ts";
import { withSnapshot } from "./objective-research.ts";
import {
  DOUBTFUL_WAITS,
  OUTAGE_WAITS,
  outagePause,
  type Pause,
  pause,
  SERVED_MS,
} from "./outage.ts";
import {
  agentContext,
  type ComparedRun,
  comparisonPrompt,
  excerpt,
  wholeOutput,
} from "./prompts.ts";
import {
  AgentOutage,
  type StageRunner,
  type StageSession,
  type TurnKind,
  writeTools,
} from "./stage-runner.ts";
import type { Repository } from "./store.ts";
import {
  digest,
  event,
  events,
  type Manifest,
  repositoryAt,
  writeJson,
} from "./store.ts";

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
 * A login that could not be refreshed for want of a network is an `AgentOutage`.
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
      const unavailable = `Unavailable pinned ${stage} model/authentication: ${choice.model}`;
      if (!model) throw new Error(unavailable);
      const login = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (login.ok) continue;
      const outage = piOutage(login.error);
      throw outage
        ? new AgentOutage(`${unavailable}: ${login.error}`, outage)
        : new Error(unavailable);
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
/**
 * The worktree was as it was checked when a reviewer or the final inspector
 * got it, and is not now that it is gone: the one `ManualRecovery` that a
 * build may answer by putting the checked version back.
 */
export class InspectorChanged extends ManualRecovery {}
export interface Candidate {
  head: string;
  tree: string;
  bytes: string;
}
/** What a turn's prompt is composed for, besides its context. */
export interface TurnBrief {
  /**
   * The session about to take the turn does not hold the phase: it is new,
   * or its context was compacted. A findings turn is then the resume brief.
   */
  resume: boolean;
  /** The session was sent this very turn already, and lost its provider in it. */
  again: boolean;
}
/**
 * A phase's implementer: the one agent that builds the phase and then fixes
 * what its review rounds find, each as a turn of the same session. The
 * session opens with the first turn there is to send, which after an
 * interruption is no longer the implement turn. A session cannot outlive
 * its process, and a turn that fails ends it, so the next turn opens
 * another: whatever it is, that session starts without the phase. Only a turn
 * that lost its provider leaves the session open, to take that turn again.
 */
export class PhaseSession<T extends TSchema = TSchema> {
  private session: StageSession<T> | undefined;
  /** The last turn compacted the session's context. */
  private compacted = false;
  /** The last turn lost its provider, and the session has it still to finish. */
  private unfinished = false;
  /** Every session opened for the phase, in order. */
  readonly opened: string[] = [];
  constructor(private readonly open: () => StageSession<T>) {}
  /**
   * Sends one turn, in the open session or a new one. `prompt` is told
   * whether that session holds the phase's earlier turns.
   */
  async send(
    kind: TurnKind,
    context: unknown,
    prompt: (brief: TurnBrief) => string,
  ): Promise<Static<T>> {
    // A session that ended since its last turn, its harness dead while a
    // review ran, takes no turn: a new one does, from the resume brief.
    // Closing it rejects when its processes are still there, and then
    // nothing is opened beside them.
    if (this.session?.ended) {
      const dead = this.session;
      this.session = undefined;
      this.compacted = false;
      this.unfinished = false;
      await dead.close();
    }
    const resume = this.session === undefined || this.compacted;
    const text = prompt({ resume, again: this.unfinished && !resume });
    if (this.session === undefined) {
      this.session = this.open();
      this.opened.push(this.session.id);
    }
    const session = this.session;
    try {
      const answer = await session.send({ kind, prompt: text, context });
      this.compacted = answer.compacted;
      this.unfinished = false;
      return answer.value;
    } catch (error) {
      if (error instanceof AgentOutage && !session.ended) {
        this.compacted = error.compacted;
        this.unfinished = true;
        throw error;
      }
      // The session is over; what follows is a new session's.
      this.session = undefined;
      this.compacted = false;
      this.unfinished = false;
      await session.close();
      throw error;
    }
  }
  /**
   * Ends the phase's session, if one is open. Rejects only when its
   * processes could not be ended.
   */
  async close(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    await session?.close();
  }
}
const CONTINUE_PARTIAL =
  "Continue partial work. Inspect git status and git diff HEAD before editing. Preserve existing changes.";
const FINISH_TURN =
  "The connection to the model's provider was lost during your last turn. Finish that turn from where it stopped: inspect git status and git diff HEAD, keep what you did, and answer as its prompt asks.";
/** One attempt of a step, as the journal names it. */
interface Attempt {
  id: string;
  input: string;
  attempt: number;
}
/** Why the partial work an interrupted writer left as `identity` is not to be gone on from, or undefined. */
export async function partialChanged(
  git: ReturnType<typeof integrationGit>,
  cwd: string,
  identity: string,
): Promise<string | undefined> {
  return identity === (await git.workDigest(cwd))
    ? undefined
    : "Edits changed after the interrupted writer. Inspect git status and restore the partial work before /obj start.";
}

/**
 * The results a suite of checks had before it was cut off, by its journal,
 * and where each new one is journaled. Such a suite runs on the attempt's
 * branch alone, at the same commit too: a check may do another thing detached.
 */
export interface KeptResults {
  had: readonly CheckEvidence[];
  ran: (result: CheckEvidence) => void;
}

export class Runtime {
  /** Only the first step that is run again may spend a user's resume. */
  private resumed = false;
  /** The retried step whose attempt runs now. */
  private attempting: Attempt | undefined;
  readonly retry: StepRunner = async (definition, input, run) => {
    const { id, recovery } = definition;
    if (recovery?.kind !== "reconcile")
      throw new Error("Retry requires reconciliation");
    const directory = this.manifest.directory;
    const identity = digest({ input, version: definition.version });
    /**
     * The last attempt allowed now: the second, or the second since the user
     * had the build go on, whatever became of those before. One that ended in
     * the queue, or that an outage kept from its end, adds one.
     */
    const allowed = () => {
      let ceiling = 2;
      const unserved = new Set<number | undefined>();
      for (const { type, data } of events(directory)) {
        const of = data as {
          id?: string;
          input?: string;
          exhausted?: number;
          attempt?: number;
        };
        if (of.id !== id || of.input !== identity) continue;
        if (type === "step-resume")
          ceiling = (of.exhausted as number) + 2 - unserved.size;
        if (type === "checks-wait") ceiling++;
        if (type === "checks-turn") ceiling--;
        if (type === "outage") unserved.add(of.attempt);
        if (type === "outage-over") unserved.delete(of.attempt);
      }
      return ceiling + unserved.size;
    };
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
                // A stop or a crash is no failure, and what failed before
                // may be over.
                if (!invoked && !this.resumed && this.wf.host.resume)
                  event(directory, "step-resume", {
                    id,
                    input: identity,
                    exhausted: previous.attempt,
                  });
                this.resumed = true;
                if (previous.attempt >= allowed())
                  return {
                    action: "manual",
                    reason: `Attempt limit reached for ${id}. Run /obj start to retry this step.`,
                  };
                return result;
              },
            },
          },
          input,
          async (ctx, values) => {
            attempt = ctx.attempt;
            invoked++;
            this.attempting = { id, input: identity, attempt };
            try {
              return await run(ctx, values);
            } finally {
              this.attempting = undefined;
            }
          },
        );
      } catch (error) {
        if (
          !attempt ||
          attempt >= allowed() ||
          this.wf.signal.aborted ||
          error instanceof ManualRecovery ||
          (error instanceof Error && error.name === "AbortError")
        )
          throw error;
        const wait = 500;
        const at = new Date(Date.now() + wait).toISOString();
        event(directory, "step-retry", {
          id,
          attempt,
          at,
          error: excerpt(errorMessage(error), 2000),
        });
        // An agent's own failure was noted where it failed.
        if (!(error instanceof Error && this.noted.has(error)))
          this.note({
            key: `step-retry:${this.objective}:${id}`,
            phase: id.split("/")[0],
            what: `Step ${id} failed and is tried again: ${excerpt(errorMessage(error), 1000)}`,
            where: `attempt ${this.manifest.id}, step ${id}`,
          });
        this.wf.host.ctx.ui.setStatus?.("orca", `${id} retry at ${at}`);
        await delay(wait, undefined, { signal: this.wf.signal });
      }
    }
  };

  /**
   * Runs `ask`, which asks an agent, again for as long as its provider is out of
   * reach or refuses to serve it: after a pause that grows, `OUTAGE_WAITS` times
   * in a row at most, and of those `DOUBTFUL_WAITS` for what may be no outage.
   * Then it is the failure of `attempt`, like anything else that comes of it.
   * Until then the attempt is not counted.
   * Hold nothing here that others wait for: a night may pass.
   */
  private async outlast<T>(
    attempt: Attempt,
    ask: () => Promise<T>,
  ): Promise<T> {
    const { directory } = this.manifest;
    let since: number | undefined;
    let pauses = 0;
    let { waits, doubtful } = this.waited(attempt);
    let met = false;
    for (;;) {
      const asked = Date.now();
      try {
        return await ask();
      } catch (error) {
        const now = Date.now();
        if (now - asked > SERVED_MS) {
          since = undefined;
          pauses = 0;
        }
        const outage = error instanceof AgentOutage;
        if (outage) waits++;
        if (outage && error.kind === "doubtful") doubtful++;
        if (!outage || waits > OUTAGE_WAITS || doubtful > DOUBTFUL_WAITS) {
          // Stopped, it did not fail.
          if (met && !this.wf.signal.aborted)
            event(directory, "outage-over", { ...attempt });
          if (
            !outage &&
            !this.wf.signal.aborted &&
            error instanceof Error &&
            error.name !== "AbortError" &&
            // What else `act` does (the tip, the branch, a record) is no agent.
            this.agents.has(error)
          ) {
            this.noted.add(error);
            this.note({
              key: `agent-failed:${this.objective}:${attempt.id}`,
              phase: attempt.id.split("/")[0],
              what: `The agent of step ${attempt.id} failed, and its provider was not out: ${excerpt(errorMessage(error), 1000)}`,
              where: `attempt ${this.manifest.id}, step ${attempt.id}`,
            });
          }
          throw error;
        }
        met = true;
        since ??= now;
        const wait = outagePause(pauses++);
        event(directory, "outage", {
          ...attempt,
          since: new Date(since).toISOString(),
          until: new Date(now + wait).toISOString(),
          waits,
          doubtful,
        });
        await this.waitFor(wait, this.wf.signal);
      }
    }
  }

  /**
   * How many times in a row the step waited for its provider already. The next
   * attempt goes on from there; a resume of the user's begins anew, whether the
   * waits ran out before or were stopped, and a step that came through asks no
   * more.
   */
  private waited({ id, input }: Attempt): { waits: number; doubtful: number } {
    const last = events(this.manifest.directory).findLast(({ type, data }) => {
      const of = data as Partial<Attempt>;
      return (
        (type === "outage" || type === "step-resume") &&
        of.id === id &&
        of.input === input
      );
    });
    return last?.type === "outage"
      ? (last.data as { waits: number; doubtful: number })
      : { waits: 0, doubtful: 0 };
  }

  /**
   * Whether a writer of `key` began before, so that its partial work may be in
   * the tree. That must be as it left it. One that was cut off, its process with
   * it, told nothing of its edits: the tree is its own then.
   */
  async checkPartial(cwd: string, key: string) {
    const last = events(this.manifest.directory).findLast(
      (e) =>
        (e.type === "partial-work" || e.type === "stage") &&
        (e.data as { key: string }).key === key,
    );
    const changed =
      last?.type === "partial-work" &&
      (await partialChanged(
        this.git,
        cwd,
        (last.data as { identity: string }).identity,
      ));
    if (changed) throw new ManualRecovery(changed);
    return last !== undefined;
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
  /** What of the worktree at `cwd` is not as `candidate` has it, if anything. */
  private async candidateChange(
    cwd: string,
    candidate: Candidate,
  ): Promise<string | undefined> {
    const git = this.git;
    const extra = await git.run(
      ["ls-files", "--others", "--exclude-standard"],
      cwd,
    );
    const diff = await git.run(
      ["diff", "--name-only", candidate.tree, "--"],
      cwd,
    );
    return extra ||
      diff ||
      (await git.run(["rev-parse", "HEAD"], cwd)) !== candidate.head ||
      (await git.run(["write-tree"], cwd)) !== candidate.tree ||
      (await git.trackedDigest(cwd)) !== candidate.bytes
      ? extra || diff || "HEAD, index or tracked contents"
      : undefined;
  }
  async assertCandidate(
    cwd: string,
    candidate: Candidate,
    command = "Check",
    Changed: typeof ManualRecovery = ManualRecovery,
  ) {
    const changed = await this.candidateChange(cwd, candidate);
    if (changed)
      throw new Changed(
        `${command}: candidate changed (${changed}). Inspect and restore the checked state, then /obj start.`,
      );
  }

  /** The failures a health signal was filed for where they happened. */
  private readonly noted = new WeakSet<Error>();
  /** The failures an agent itself threw, when it was asked. */
  private readonly agents = new WeakSet<Error>();
  private asked<T>(reply: Promise<T>): Promise<T> {
    return reply.catch((error) => {
      if (error instanceof Error) this.agents.add(error);
      throw error;
    });
  }
  /**
   * Files a health signal of this attempt: Orca's own, or with `stage` what
   * an agent of it noted in its reply. It never fails or holds up the build.
   */
  note(noticed: Omit<Noticed, "from" | "objective">, stage?: string): void {
    const { ctx } = this.wf.host;
    let session: string | undefined;
    let conversation: string | undefined;
    try {
      // Its recording, which is what a validator can read.
      session = logs.get()?.recording ?? ctx.sessionManager?.getSessionId();
      conversation = ctx.sessionManager?.getSessionFile();
    } catch {
      // A context that ended names no session.
    }
    noteHealth(healthDir(repositoryAt(this.manifest.repository).storage), {
      ...noticed,
      objective: this.objective,
      from: {
        kind: stage === undefined ? "orca" : "agent",
        ...(session ? { session } : {}),
        ...(conversation ? { conversation } : {}),
        ...(stage === undefined ? {} : { stage }),
      },
    });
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
    readonly objective: string,
    private readonly waitFor: Pause = pause,
  ) {
    this.git = integrationGit(wf.exec, manifest.repository);
    this.identity = digest(manifest);
  }
  /** What a spawn of `stage`'s row is given besides its prompt. */
  private spawnOptions(
    row: StageConfig,
    cwd: string,
    phase: string,
    mutating: boolean,
  ): Omit<SpawnOptions, "prompt"> {
    return {
      cwd,
      subject: {
        objective: this.objective,
        attempt: this.manifest.id,
        phase,
      },
      // The whole frozen choice: harness, model and thinking level.
      ...row,
      // Whoever judges has a shell to try what is there, and no tool that edits.
      tools: mutating ? writeTools : [...inspectionTools],
      // A review or an inspection judges what is in front of it, offline.
      ...(mutating ? { web: true } : {}),
      noExtensions: true,
      approve: true,
    };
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
    const mutating = prompt.mutating ?? false;
    const row = frozenRow(this.manifest, stage);
    return this.agentStep(
      stage,
      stage,
      key,
      cwd,
      context,
      schema,
      mutating,
      ({ provisioning, continuing }) =>
        this.agent({
          stage,
          // The reviewer may note what looks wrong with the way it is run.
          schema: stage === "code-review" ? withHealthNotes(schema) : schema,
          prompt:
            "compose" in prompt
              ? [
                  prompt.compose(context),
                  provisioning,
                  continuing ? CONTINUE_PARTIAL : undefined,
                ]
                  .filter((part) => part !== undefined)
                  .join("\n\n")
              : JSON.stringify({
                  ...(prompt.brief
                    ? { brief: this.manifest.brief.content }
                    : {}),
                  context: agentContext(context),
                  ...(provisioning ? { provisioning } : {}),
                }),
          context,
          options: {
            prompt: "",
            ...this.spawnOptions(row, cwd, key.split("/")[0] ?? key, mutating),
          },
        }),
    );
  }
  /**
   * The implementer of `phase`, on the `implement` row this attempt froze:
   * one session for all the phase's turns, its answers conforming to
   * `schema`, the only one it has. Nothing opens until the first turn is
   * sent. The session belongs to the run, not to the step that happens to
   * send its first turn: a step's scope ends with the step.
   */
  implementer<T extends TSchema>(
    phase: string,
    cwd: string,
    schema: T,
  ): PhaseSession<T> {
    const row = frozenRow(this.manifest, "implement");
    return new PhaseSession<T>(() => {
      const open = this.agent.open;
      if (!open) throw new Error("The stage runner opens no agent session");
      return withExecutionScope(this.wf.scope, () =>
        open({
          stage: "implement",
          // The answers the session checks may carry health notes;
          // `agentStep` takes them off before the turn's own schema is met.
          schema: withHealthNotes(schema),
          options: this.spawnOptions(row, cwd, phase, true),
        }),
      );
    });
  }
  /**
   * Sends `session` one turn as the journaled step `key`, whose input is
   * `context`: a phase's implement turn, or one that fixes what a review
   * round, a failed check or a refused commit found. Each turn is a step of
   * its own, so a resume replays the turns that completed and sends the
   * first that did not, to a session opened for it. `compose` writes the
   * prompt from the context, and is told when the session lacks the phase. A
   * session that lost its provider in the turn holds the prompt, and is only
   * asked to finish.
   */
  async turn<T extends TSchema, C = unknown>(
    session: PhaseSession<T>,
    kind: TurnKind,
    key: string,
    cwd: string,
    context: C,
    schema: T,
    compose: (context: C, brief: TurnBrief) => string,
  ): Promise<Static<T>> {
    return this.agentStep(
      "implement",
      kind,
      key,
      cwd,
      context,
      schema,
      true,
      ({ provisioning, continuing }) =>
        session.send(kind, context, (brief) =>
          brief.again
            ? FINISH_TURN
            : [
                compose(context, brief),
                provisioning,
                continuing ? CONTINUE_PARTIAL : undefined,
              ]
                .filter((part) => part !== undefined)
                .join("\n\n"),
        ),
    );
  }
  /**
   * The journaled step around one agent answer, a one-shot stage's or a
   * session turn's: `row` is the frozen row it runs on, `label` what the
   * journal calls it, and `ask` gets the answer.
   */
  private async agentStep<T extends TSchema, C>(
    row: Exclude<Stage, "spec">,
    label: string,
    key: string,
    cwd: string,
    context: C,
    schema: T,
    mutating: boolean,
    ask: (said: {
      provisioning: string | undefined;
      continuing: boolean;
    }) => Promise<unknown>,
  ): Promise<Static<T>> {
    const m = this.manifest;
    const input = {
      manifest: this.identity,
      cwd,
      context,
      model: frozenRow(m, row),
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
      () =>
        this.outlast(this.attempting as Attempt, async () => {
          if ((await this.git.run(["rev-parse", "HEAD"], cwd)) !== m.baseCommit)
            throw new ManualRecovery(
              "The objective HEAD changed. Inspect it before resuming.",
            );
          await this.assertBranch(cwd);
          const checked =
            !mutating && (label === "code-review" || label === "verify")
              ? (events(m.directory).findLast((e) => e.type === "candidate")
                  ?.data as Candidate | undefined)
              : undefined;
          if (checked) await this.assertCandidate(cwd, checked, label);
          // Whoever judges has a shell. Its answer counts, and its step
          // completes, only when it left the worktree as it found it: on the
          // branch, and as it was checked.
          const untouched = async () => {
            if (!checked) return;
            await this.assertBranch(cwd);
            await this.assertCandidate(cwd, checked, label, InspectorChanged);
          };
          const continuing = mutating && (await this.checkPartial(cwd, key));
          event(m.directory, "stage", { key, stage: label, cwd });
          // The first stage after a failed provisioning hears about it: it
          // may be the agent that fixes the build. So does every inspection:
          // each begins anew, and nobody fixes it between them.
          const provisioning = this.provisioning.get(cwd);
          if (label !== "verify") this.provisioning.delete(cwd);
          const said = takeHealthNotes(
            await this.asked(ask({ provisioning, continuing })).catch(
              async (error) => {
                // Whoever is asked next has not heard it.
                if (provisioning && error instanceof AgentOutage)
                  this.provisioning.set(cwd, provisioning);
                if (mutating) {
                  const git = integrationGit(this.wf.host.pi, cwd);
                  event(m.directory, "partial-work", {
                    key,
                    identity: await git.workDigest(cwd),
                  });
                }
                // What an inspector that failed left is its own all the same.
                if (!this.wf.signal.aborted) await untouched();
                throw error;
              },
            ),
          );
          await untouched();
          const value = validate(schema, said.answer, key);
          // The turn has ended: what its agent noted is filed now.
          for (const note of said.notes)
            this.note({ ...note, phase: key.split("/")[0] }, label);
          writeJson(
            path.join(
              m.directory,
              mutating
                ? "plans"
                : label === "code-review"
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
        }),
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
    await noteSetupFailure(
      this.wf.exec,
      repositoryAt(this.manifest.repository),
      result,
      { cwd, objective: this.objective, phase: key.split("/")[0] },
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
        warning = `${warning ?? "Provisioning: ok"}; it left the tree dirty (run /health setup): ${dirty.split("\n").slice(0, 5).join(", ")}`;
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
   * Refuses to go on when `cwd` is on another branch than the attempt's, even
   * at the same commit: the phase would be committed there.
   */
  async assertBranch(cwd: string): Promise<void> {
    const { targetRef } = this.manifest;
    const ref = await this.git.run(
      ["rev-parse", "--symbolic-full-name", "HEAD"],
      cwd,
    );
    if (ref !== targetRef)
      throw new ManualRecovery(
        `The objective worktree is no longer on ${targetRef.replace("refs/heads/", "")}. Check it out there, then /obj start.`,
      );
  }
  /**
   * Runs `body` with this run's secret links stripped from `cwd`, and places
   * them again afterwards: for a stage that reads adversarial content and
   * needs no credentials. A file that sits in the place of one by then, as a
   * tool makes a default `.env`, is moved into the attempt's directory, and
   * the chat says so: whatever runs next needs the project's own.
   */
  async withoutSecrets<T>(cwd: string, body: () => Promise<T>): Promise<T> {
    const { root, directory } = this.manifest;
    const { exec, host } = this.wf;
    const removed = removeSecrets(root, cwd);
    try {
      return await body();
    } finally {
      try {
        const taken = (await placeSecrets(exec, root, cwd)).filter(
          ({ path: rel, outcome }) =>
            outcome === "skipped-exists" && removed.includes(rel),
        );
        for (const { path: rel } of taken) {
          const aside = path.join(directory, "moved-aside", randomUUID(), rel);
          fs.mkdirSync(path.dirname(aside), { recursive: true });
          fs.renameSync(path.join(cwd, rel), aside);
          objNotice(
            host.pi,
            `A file was made at ${rel} during a review, where the worktree has the link to your secrets file. The link is back, and the file is now ${aside}`,
            "warning",
          );
        }
        if (taken.length) await placeSecrets(exec, root, cwd);
      } catch (error) {
        event(directory, "cleanup-error", {
          cwd,
          error: `secrets placement failed: ${String(error)}`,
        });
      }
    }
  }
  /**
   * Runs `run`, which runs checks of the repository, in this objective's turn
   * at them. The wait for it is none of a check's time, and an attempt that
   * ends in it is not counted. The turn ends once every process `run` started
   * through its `exec` is gone: when one cannot be ended this throws, and the
   * turn is kept meanwhile.
   */
  async inTurn<T>(run: (exec: Exec) => Promise<T>): Promise<T> {
    const step = this.attempting && {
      id: this.attempting.id,
      input: this.attempting.input,
    };
    const { directory, repository } = this.manifest;
    const { signal } = this.wf;
    const scope = this.wf.scope.fork();
    let queued = false;
    const turned = () => {
      if (step && queued) event(directory, "checks-turn", step);
    };
    let release: () => void;
    try {
      release = await takeCheckSlot(
        repositoryAt(repository),
        this.objective,
        signal,
        () => {
          if (step) event(directory, "checks-wait", step);
          queued = true;
        },
      );
    } catch (error) {
      // Only being stopped in the queue is free: a queue that fails is an outage.
      if (!signal.aborted) turned();
      throw error;
    }
    try {
      turned();
      return await run({ exec: scopedExec(scope) });
    } finally {
      await endTurn(scope, release);
    }
  }
  /**
   * Runs `commands` in `cwd`, one after the other in one turn: a suite's checks
   * may build on what the ones before them left. With `kept` they are the rest
   * of a suite that was cut off: its results so far come first, and each new
   * one is handed over as its command ends, before anything else is written
   * of it.
   */
  async commands(
    cwd: string,
    commands: readonly Command[],
    key: string,
    candidate?: Candidate,
    kept?: KeptResults,
  ): Promise<CheckEvidence[]> {
    // Cut off after its last command: nothing runs, so no turn is taken.
    if (kept && !commands.length)
      return this.runCommands(
        this.wf.exec,
        cwd,
        commands,
        key,
        candidate,
        kept,
      );
    return this.inTurn((exec) =>
      this.runCommands(exec, cwd, commands, key, candidate, kept),
    );
  }
  /** Journals where `result`'s check wrote, when it wrote anything. */
  private linkOutput({ id, output }: CheckEvidence): void {
    if (fs.existsSync(output) && fs.readdirSync(output).length)
      event(this.manifest.directory, "check-output", {
        check: id,
        directory: output,
      });
  }
  private async runCommands(
    exec: Exec,
    cwd: string,
    commands: readonly Command[],
    key: string,
    candidate?: Candidate,
    kept?: KeptResults,
  ): Promise<CheckEvidence[]> {
    const evidence: CheckEvidence[] = [...(kept?.had ?? [])];
    const root = path.join(this.manifest.directory, "verification");
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, key.replaceAll("/", "-"));
    // Inside the turn: the worktree may have changed while this waited.
    if (candidate) await this.assertCandidate(cwd, candidate);
    if (kept && commands.length) await this.assertBranch(cwd);
    // What follows a result in the journal is made from it again: a cut
    // after it left the link to its output or the file behind.
    if (kept?.had.length) {
      const linked = new Set(
        events(this.manifest.directory).flatMap((e) =>
          e.type === "check-output"
            ? [(e.data as { directory: string }).directory]
            : [],
        ),
      );
      for (const result of kept.had)
        if (!linked.has(result.output)) this.linkOutput(result);
      writeJson(`${file}.json`, evidence);
    }
    for (const command of commands) {
      const output = fs.mkdtempSync(`${file}-${command.id}-`);
      const result = await executeCheck(
        exec,
        cwd,
        command,
        output,
        this.wf.signal,
        async () => {
          if (candidate) await this.assertCandidate(cwd, candidate, command.id);
        },
      );
      // The journal first, once the worktree is known to be as it was: it is
      // the one word that the command ran, and has where its output is. The
      // link to that and the file follow, and are made from it again where
      // a suite was cut off between them.
      if (kept) {
        await this.assertBranch(cwd);
        kept.ran(result);
      }
      this.linkOutput(result);
      evidence.push(result);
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
    const { directory } = this.manifest;
    const input = digest({ base, command, current });
    const id = `comparison-${input}`;
    const file = path.join(directory, "verification", `${id}.json`);
    if (fs.existsSync(file))
      return JSON.parse(fs.readFileSync(file, "utf8")).same === true;
    const { signal, host, exec } = this.wf;
    // A resume has the tries that are left, and no more.
    const failed = events(directory).filter(
      (e) =>
        e.type === "comparison-failed" && (e.data as { id: string }).id === id,
    ).length;
    for (let i = failed; i < 2; i++) {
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
            // Output too long for the prompt goes where the agent works, once
            // the base's check, which must not see it, is over.
            const files = fs.mkdtempSync(
              path.join(snapshot.cwd, "orca-output-"),
            );
            const compared = (
              name: string,
              run: CheckEvidence,
            ): ComparedRun => {
              const text = wholeOutput(run.detail);
              if (text === undefined) return run;
              const whole = path.join(files, `${name}.txt`);
              fs.writeFileSync(whole, text);
              return { ...run, whole };
            };
            const prompt = comparisonPrompt(
              base,
              command,
              compared("base", original),
              compared("candidate", current),
            );
            const attempt = { id, input, attempt: i + 1 };
            const review = await this.outlast(attempt, () =>
              this.asked(
                snapshot.ask(
                  "code-review",
                  "code-review",
                  prompt,
                  Type.Object({
                    same: Type.Boolean(),
                    reason: Type.String({ minLength: 1 }),
                  }),
                ),
              ),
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
            `Could not tell whether ${command.id} was already failing before this build (${errorMessage(error).replace(/\.$/, "")}). It is treated as this build's failure and must pass.`,
            "warning",
          );
        } else event(directory, "comparison-failed", { id });
      }
    }
    return false;
  }
}
