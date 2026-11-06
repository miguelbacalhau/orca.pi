import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { ManualRecovery, readDurableLines } from "../../core/execution/api.ts";
import { fileIntegrationStore } from "../../core/integration/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import { runGraph } from "../../core/scheduler/api.ts";
import { defineStore } from "../../core/state/api.ts";
import {
  listAgents,
  sumUsage,
  type TokenUsage,
  type UsageSummary,
} from "../../core/subagents/api.ts";
import {
  declarePhase,
  defineWorkflow,
  implementPhase,
  readJournal,
  runWorkflow,
  type WorkflowContext,
  type WorkflowHandle,
} from "../../core/workflow/api.ts";
import { reserveUnoccupiedTarget } from "../../core/worktree/api.ts";
import { approveDocument } from "./approval.ts";
import {
  assertAssessment,
  assessmentSchema,
  bindSpec,
  fixLocation,
  type Item,
  type Review,
  recordedReviewSchema,
  recordedSpecSchema,
  repairSchema,
  type Spec,
  specDraftSchema,
  VERSION,
  validateSpec,
  verificationSchema,
} from "./contracts.ts";
import { orcaNotice } from "./notice.ts";
import {
  type Delivery,
  executeItem,
  ItemStopped,
  PublicationQueue,
  publish,
  reviewAndCommit,
  verifyReceipt,
} from "./pipeline.ts";
import { Slots, WaveBlocked, WavePlanner } from "./planning.ts";
import {
  agentCheck,
  agentSpec,
  bindingSections,
  type RepairContext,
  repairPrompt,
} from "./prompts.ts";
import {
  type ResolutionAnswer,
  ResolutionPending,
  resolveBlocker,
  saveResolution,
} from "./resolution.ts";
import { runSnapshot, snapshotSpec } from "./run-snapshot.ts";
import { type OrcaHost, Runtime, validateModels } from "./runtime.ts";
import { type StageRunner, stageRunner } from "./stage-runner.ts";
import {
  executorIndicator,
  noticeLevel,
  phaseName,
  runStatus,
  statusRow,
} from "./status.ts";
import {
  acquireRunOwner,
  archived,
  atomicText,
  controlSchema,
  digest,
  event,
  events,
  lockPresent,
  type Manifest,
  materialize,
  type Repository,
  readJson,
  terminalEvent,
  view,
  writeJson,
} from "./store.ts";

export const progress = defineStore<ReturnType<typeof view>[]>([]);
export const reportSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    runId: Type.String(),
    status: Type.Union([Type.Literal("complete"), Type.Literal("blocked")]),
    commit: Type.String(),
    branch: Type.String(),
    branchVerified: Type.Boolean(),
    coverage: verificationSchema.properties.coverage,
    items: Type.Array(
      Type.Object({
        id: Type.String(),
        status: Type.String(),
        detail: Type.String(),
      }),
    ),
    blockers: Type.Array(Type.String()),
    retained: Type.Array(Type.String()),
    evidence: Type.String(),
    findings: Type.Array(
      Type.Object({
        item: Type.String(),
        round: Type.Integer(),
        findings: recordedReviewSchema.properties.findings,
      }),
    ),
    deviations: Type.Array(Type.String()),
    cleanupErrors: Type.Array(Type.String()),
    // Only in reports written before usage was read from the sidecars.
    usage: Type.Optional(Type.Literal("unavailable")),
  },
  { additionalProperties: false },
);
export type Report = Static<typeof reportSchema>;
/** `12.3k in · 4.5k out · 1.2k cache read · 0 cache write · $0.1234`. */
export function formatUsage(usage: TokenUsage): string {
  const count = (n: number) =>
    n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
  return `${count(usage.input)} in · ${count(usage.output)} out · ${count(usage.cacheRead)} cache read · ${count(usage.cacheWrite)} cache write · $${usage.cost.toFixed(4)}`;
}
function renderUsage(usage: UsageSummary): string {
  const rows = Object.entries(usage.byAgent)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([name, agent]) =>
        `| ${name.replace(/^orca-/, "")} | ${formatUsage(agent.completed)} | ${formatUsage(agent.failedOrAborted)} | ${agent.attempts} |`,
    );
  return (
    `## Usage\n\n` +
    (rows.length
      ? `| Stage | Completed | Failed or aborted | Attempts |\n| --- | --- | --- | --- |\n${rows.join("\n")}\n\n`
      : "No agents recorded.\n\n") +
    `Total: ${formatUsage(usage.total)}\n` +
    `Unreported attempts: ${usage.unreported}\n\n` +
    "Research agents run before the run exists and are not counted.\n"
  );
}
/** Each review key's last round findings that were not fixed. */
function renderUnresolved(findings: Report["findings"]): string {
  const last = new Map<string, Report["findings"][number]>();
  for (const review of findings)
    if ((last.get(review.item)?.round ?? -1) <= review.round)
      last.set(review.item, review);
  const rows = [...last.values()].flatMap((review) =>
    review.findings
      .filter((f) => f.disposition !== "fixed")
      .map((f) => {
        const where = fixLocation(f);
        return `- ${review.item} ${f.id} (${f.severity}, ${f.disposition}${where === "local-code" ? "" : `, fix in ${where}`}) ${f.location} — ${f.rationale}`;
      }),
  );
  return rows.length ? rows.join("\n") : "None";
}
/** Pure: the Markdown of `report`, with the run's usage when it is given. */
export function renderReport(report: Report, usage?: UsageSummary): string {
  return `# Orca ${report.status}\n\nBranch: ${report.branch}\nCommit: ${report.commit}\nBranch checks: ${report.branchVerified ? "passed" : "failed or unavailable"}\n\n## Requirement coverage\n\n${report.coverage.map((r) => `- ${r.briefId}: ${r.met ? "met" : "UNMET"} — ${r.evidence}`).join("\n")}\n\n## Items\n\n${report.items.map((i) => `- ${i.id}: ${i.status} ${i.detail}`).join("\n")}\n\n## Blockers\n\n${report.blockers.join("\n")}\n\n## Unresolved findings\n\n${renderUnresolved(report.findings)}\n\n## Retained work\n\n${report.retained.join("\n")}\n\nEvidence, findings, checks and cleanup errors: ${report.evidence}\n${usage ? `\n${renderUsage(usage)}` : "Token usage: unavailable\n"}`;
}
/** Every attempt's spend, from the sidecars under the run's `agents/`. */
export function runUsage(manifest: Manifest): UsageSummary {
  return sumUsage(listAgents(path.join(manifest.directory, "agents")));
}
/**
 * `report` as every caller renders it: with the run's usage read from its
 * durable sidecars, so usage is never stored in the checkpointed report.
 */
export function renderRunReport(manifest: Manifest, report: Report): string {
  return renderReport(report, runUsage(manifest));
}
/**
 * The footer's short indicator for the run this session is executing. An
 * objective's run says how many of its phases are delivered, and
 * `stopping` once asked to stop, now or after the phases in flight.
 */
export function runIndicator(
  state: ReturnType<typeof view>,
  frame: number,
  objective?: { stopping: boolean },
): string {
  if (objective)
    return executorIndicator(
      {
        kind: "run",
        stopping:
          objective.stopping ||
          state.cancellation === "cancelling" ||
          state.cancellation === "requested",
        done: state.items.filter((item) => item.stage === "succeeded").length,
        total: state.items.length,
      },
      frame,
    );
  const row = state.resolutions.length
    ? statusRow("needs-input")
    : state.cancellation === "cancelling" || state.cancellation === "requested"
      ? statusRow("cancelling")
      : undefined;
  if (row !== undefined) return `${row.symbol} orca ${row.word}`;
  const progress =
    state.phase === "Implementation" && state.items.length
      ? ` ${state.items.filter((item) => item.stage === "succeeded").length}/${state.items.length}`
      : "";
  return `${statusRow("running", frame).symbol} orca ${phaseName(state.phase)}${progress}`;
}
function saveReport(manifest: Manifest, report: Report): void {
  writeJson(path.join(manifest.directory, "report.json"), report);
  atomicText(
    path.join(manifest.directory, "report.md"),
    renderRunReport(manifest, report),
  );
}
/**
 * The worktrees this run created and that still exist, read from its own
 * records: every snapshot it journaled, and the candidate each publication
 * attempt's integration record names. Names are never matched, so a run
 * slugged `auth` does not claim `auth-v2`'s worktrees.
 */
function retainedWorktrees(
  manifest: Manifest,
  history: ReturnType<typeof events>,
): string[] {
  const candidate = (operationId: string) => {
    try {
      const record = fileIntegrationStore(
        path.join(manifest.directory, "integration", `${operationId}.jsonl`),
      ).read() as { candidatePath: string } | undefined;
      return record ? [record.candidatePath] : [];
    } catch {
      // An unreadable record already stopped publication; the report still lists the rest.
      return [];
    }
  };
  const paths = history.flatMap((e) =>
    e.type === "retained-worktree"
      ? [(e.data as { cwd: string }).cwd]
      : e.type === "integration"
        ? candidate((e.data as { operationId: string }).operationId)
        : [],
  );
  return [...new Set(paths)].filter((cwd) => fs.existsSync(cwd));
}
/**
 * The contract as agents and the approval see it: the brief's binding
 * outcome, constraints, direction and doubt rule first, and no controller
 * gates.
 */
function renderSpec(contract: Spec): string {
  const spec = agentSpec(contract);
  const io = [
    ...(contract.inputs.length
      ? [`Inputs:\n${contract.inputs.map((i) => `- ${i}`).join("\n")}`]
      : []),
    ...(contract.outputs.length
      ? [`Outputs:\n${contract.outputs.map((o) => `- ${o}`).join("\n")}`]
      : []),
  ];
  return `# Execution contract\n\n## Binding\n\n${[...bindingSections(contract), ...io].join("\n\n")}\n\n## Requirements\n\n${spec.requirements.map((r) => `- ${r.id} ← ${r.briefIds.join(", ")}: ${r.text} (acceptance: ${r.acceptanceIds.join(", ")})`).join("\n")}\n\n${spec.items.map((i) => `## ${i.id}: ${i.title}\n\nDependencies: ${i.dependencies.join(", ") || "none"}\nFiles: ${i.files.join(", ")}\nRequirements: ${i.requirements.join(", ")}\nAcceptance: ${i.acceptance.map((c) => `${c.id}: ${c.run}`).join("; ")}\n`).join("\n")}\n\n## Full contract\n\n\`\`\`json\n${JSON.stringify(spec, null, 2)}\n\`\`\`\n`;
}

function assessmentReason(assessment: Static<typeof assessmentSchema>): string {
  return [
    ...assessment.blockers,
    ...assessment.coverage
      .filter((entry) => !entry.preserved)
      .map((entry) => `${entry.briefId}: ${entry.evidence}`),
  ].join("\n\n");
}

/**
 * The phases a run goes through. Runs from before readiness waves also
 * journaled a `Planning` phase between specification and implementation.
 */
const phaseNames = [
  "Preflight",
  "Specification",
  "Implementation",
  "Verification",
];
const phases = phaseNames.map((name) =>
  declarePhase(name, Type.Null(), Type.Unknown()),
);
export interface ControllerDeps {
  agent?: StageRunner;
  preflight?: (ctx: ExtensionContext, manifest: Manifest) => Promise<void>;
  onResolution?: (
    ctx: ExtensionContext,
    repo: Repository,
    manifest: Manifest,
  ) => void;
}
export interface StartOptions {
  resolution?: ResolutionAnswer;
}
/** Thrown for an item a stopping run no longer schedules. */
export class NotScheduled extends Error {
  constructor(id: string) {
    super(`${id} was not started: the run stopped scheduling new work`);
    this.name = "NotScheduled";
  }
}
/**
 * Why an objective run's item ended on a blocker it cannot settle itself,
 * or undefined: its wave's planners failed again after the replan, or its
 * review loop reached a stop point. Other failures leave the phase pending.
 */
export function blockerOf(id: string, error: unknown): string | undefined {
  if (error instanceof WaveBlocked) return error.troubles.get(id);
  if (error instanceof ItemStopped) return error.message;
  return undefined;
}
/** The session's say over a run in flight: whether it still schedules new items. */
export interface RunControl {
  scheduling(): boolean;
}
const scheduling: RunControl = { scheduling: () => true };
export function workflow(
  manifest: Manifest,
  deps: ControllerDeps = {},
  control: RunControl = scheduling,
) {
  return defineWorkflow({
    name: "feature-v1",
    description: "Approved feature lifecycle",
    args: Type.Null(),
    result: reportSchema,
    phases,
    async run(wf: WorkflowContext<OrcaHost>) {
      const runtime = new Runtime(
        wf,
        manifest,
        deps.agent ?? stageRunner(wf.host.ctx),
      );
      // An objective's run: its frozen inputs replace the spec stage.
      const frozen = runSnapshot(manifest);
      const specFile = path.join(manifest.directory, "spec.json");
      if (fs.existsSync(specFile)) {
        const fingerprint = digest(readJson(specFile, recordedSpecSchema));
        if (
          !events(manifest.directory).some(
            (e) =>
              e.type === "spec-intent" &&
              (e.data as { digest: string }).digest === fingerprint,
          )
        )
          throw new ManualRecovery(
            "spec.json differs from the recorded immutable execution contract",
          );
      }
      const historyAtStart = events(manifest.directory);
      const ready = historyAtStart
        .slice(
          historyAtStart.findLastIndex(
            (e) => e.type === "resolution-reopened",
          ) + 1,
        )
        .findLast((e) => e.type === "report-ready")?.data as
        | { digest: string }
        | undefined;
      if (ready) {
        const saved = readJson(
          path.join(manifest.directory, "report.json"),
          reportSchema,
        );
        if (
          saved.runId !== manifest.id ||
          saved.branch !== manifest.targetRef ||
          digest(saved) !== ready.digest
        )
          throw new ManualRecovery("Terminal report identity/content changed");
        const tip = await runtime.git
          .resolve(manifest.targetRef)
          .catch(() => manifest.baseCommit);
        if (tip !== saved.commit)
          throw new ManualRecovery(
            "Deliverable changed after the terminal report",
          );
        for (const e of events(manifest.directory))
          if (e.type === "delivered")
            await verifyReceipt(runtime, e.data as Delivery);
        atomicText(
          path.join(manifest.directory, "report.md"),
          renderRunReport(manifest, saved),
        );
        return saved;
      }
      const report: Report = {
        version: VERSION,
        runId: manifest.id,
        status: "blocked",
        commit: manifest.baseCommit,
        branch: manifest.targetRef,
        branchVerified: false,
        coverage: manifest.brief.content.requirements.map((r) => ({
          briefId: r.id,
          met: false,
          evidence: "No delivery evidence",
        })),
        items: [],
        blockers: [],
        retained: [],
        evidence: manifest.directory,
        findings: [],
        deviations: [],
        cleanupErrors: [],
      };
      const runPhase = async <T>(
        index: number,
        body: () => Promise<T>,
      ): Promise<T> => {
        event(manifest.directory, "phase", { phase: phaseNames[index] });
        return (await wf.phase(implementPhase(phases[index], body), null)) as T;
      };
      try {
        // Before readiness waves every item was planned up front in a
        // Planning phase, and each build revalidated its plan; those
        // journaled steps cannot replay into waves.
        if (
          historyAtStart.some(
            (e) =>
              e.type === "phase" &&
              (e.data as { phase: string }).phase === "Planning",
          )
        )
          throw new Error(
            "This run planned every item up front, before Orca planned items in readiness waves, so it cannot be resumed; start the feature again with /orca new",
          );
        const snapshot = await runPhase(0, async () => {
          await (deps.preflight ?? validateModels)(wf.host.ctx, manifest);
          // An objective's run probes in the idle objective worktree: its
          // `orca-<slug>` name is the run flow's base worktree.
          const cwd = manifest.objective
            ? manifest.objective.worktree
            : await runtime.snapshot("base", manifest.baseCommit);
          const seen = new Set<string>();
          for (const [stage, model] of Object.entries(
            manifest.options.models,
          )) {
            if (seen.has(digest(model))) continue;
            seen.add(digest(model));
            // Detect child startup/trust/auth failures before the expensive spec stage.
            await runtime.stage(
              stage as keyof typeof manifest.options.models,
              `preflight/${stage}`,
              cwd,
              {
                instruction:
                  "Startup probe only: read README.md if present, then return ok=true. Do not modify files.",
              },
              Type.Object({ ok: Type.Literal(true) }),
              { brief: false },
            );
          }
          await wf.step(
            {
              id: "deliverable/create",
              version: VERSION,
              input: Type.Unknown(),
              output: Type.String(),
              metadata: Type.Unknown(),
              maxAttempts: 2,
              recovery: {
                kind: "reconcile",
                reconcile: async () => {
                  const actual = await runtime.git
                    .resolve(manifest.targetRef)
                    .catch(() => undefined);
                  if (!actual) return { action: "restart" };
                  const receipts = events(manifest.directory)
                    .filter((e) => e.type === "delivered")
                    .map((e) => (e.data as Delivery).receipt.acceptedCommit);
                  if (
                    actual !== manifest.baseCommit &&
                    !receipts.includes(actual)
                  ) {
                    // Publication can have succeeded before feature delivery was journaled;
                    // the integration store will reconcile this during the item pipeline.
                    const stores = path.join(manifest.directory, "integration");
                    const evidence =
                      fs.existsSync(stores) &&
                      fs
                        .readdirSync(stores)
                        .some(
                          (file) =>
                            file.endsWith(".jsonl") &&
                            fs
                              .readFileSync(path.join(stores, file), "utf8")
                              .includes(actual),
                        );
                    if (!evidence)
                      return {
                        action: "manual",
                        reason:
                          "Deliverable moved without publication evidence",
                      };
                  }
                  return { action: "completed", value: manifest.targetRef };
                },
              },
            },
            { target: manifest.targetRef, commit: manifest.baseCommit },
            async (p) => {
              p.intent({
                target: manifest.targetRef,
                commit: manifest.baseCommit,
              });
              if (await runtime.git.occupied(manifest.targetRef))
                throw new Error("Deliverable is occupied");
              await runtime.git.run([
                "update-ref",
                manifest.targetRef,
                manifest.baseCommit,
                "",
              ]);
              return manifest.targetRef;
            },
          );
          return cwd;
        });
        const spec = await runPhase(1, async () => {
          // The planning gate already did the spec stage and its review.
          if (frozen) {
            const contract = snapshotSpec(frozen);
            atomicText(
              path.join(manifest.directory, "spec.md"),
              renderSpec(contract),
            );
            return contract;
          }
          let feedback = "";
          let humanResolution: string | undefined;
          // A draft gets one independent review; blocking findings trigger
          // exactly one automatic revise whose output is final — no re-review,
          // since a second blind pass churns instead of converging and item
          // reviews still gate everything built over the spec. Only a final
          // revision that fails deterministic validation asks the human.
          let final = false;
          for (let revision = 0; ; revision++) {
            const generated = await runtime.stage(
              "spec",
              `spec/revision-${revision}`,
              snapshot,
              { options: manifest.options, feedback },
              specDraftSchema,
              { brief: true },
            );
            // The draft as it would bind; validation and review decide whether it does.
            let contract = bindSpec(generated, manifest.brief.content);
            atomicText(
              path.join(manifest.directory, "spec.md"),
              `> Draft — pending validation and review.\n\n${renderSpec(contract)}`,
            );
            let assessment: Static<typeof assessmentSchema> | undefined;
            let failure: unknown;
            try {
              contract = validateSpec(
                generated,
                manifest.brief.content,
                manifest.options,
              );
            } catch (error) {
              failure = error;
            }
            if (!failure && !final) {
              assessment = await runtime.stage(
                "reconcile",
                `spec/coverage-${revision}`,
                snapshot,
                {
                  spec: contract,
                  ...(humanResolution ? { resolution: humanResolution } : {}),
                  instructions:
                    "Spec review: check semantic coverage and intermediate integration feasibility; block only on critical or high problems.",
                },
                assessmentSchema,
                { brief: true },
              );
              try {
                assertAssessment(assessment, manifest.brief.content);
              } catch (error) {
                failure = error;
              }
            }
            if (failure) {
              wf.signal.throwIfAborted();
              const reason = assessment
                ? assessmentReason(assessment) || String(failure)
                : String(failure);
              // A reopened blocked run asks before any new model revision.
              const reopened = events(manifest.directory).some(
                (e) =>
                  e.type === "resolution-reopened" &&
                  (e.data as { revision?: number }).revision === revision,
              );
              if (!final && !reopened) {
                final = true;
                // Replays re-enter this branch; journal the revise once.
                if (
                  !events(manifest.directory).some(
                    (e) =>
                      e.type === "spec-revise" &&
                      (e.data as { revision: number }).revision === revision,
                  )
                )
                  event(manifest.directory, "spec-revise", {
                    revision,
                    reason,
                  });
                feedback = JSON.stringify({
                  ...(humanResolution ? { resolution: humanResolution } : {}),
                  review: reason,
                  previousSpec: generated,
                  instructions:
                    "Revise the previous spec: address or explicitly rebut each finding (a rebuttal is a risks entry naming the finding and why it stands). This revision is final and is not re-reviewed.",
                });
                continue;
              }
              final = false;
              const resolution = await resolveBlocker(runtime, {
                id: `spec-${revision}`,
                phase: "Specification",
                reason,
                context: {
                  spec: generated,
                  ...(assessment ? { assessment } : {}),
                },
              });
              humanResolution = resolution;
              feedback = JSON.stringify({
                resolution,
                reason,
                previousSpec: generated,
              });
              continue;
            }
            event(manifest.directory, "spec-intent", {
              revision,
              digest: digest(contract),
            });
            writeJson(path.join(manifest.directory, "spec.json"), contract);
            atomicText(
              path.join(manifest.directory, "spec.md"),
              renderSpec(contract),
            );
            if (manifest.brief.content.checkpoint === "straight-through")
              return contract;
            feedback = await wf.step(
              {
                id: `spec/checkpoint-${revision}`,
                version: VERSION,
                input: Type.String(),
                output: Type.String(),
                maxAttempts: 2,
                recovery: {
                  kind: "reconcile",
                  reconcile: async (_p, _i, previous) =>
                    previous.status === "completed"
                      ? {
                          action: "completed",
                          value: previous.output as string,
                        }
                      : { action: "restart" },
                },
              },
              digest(contract),
              async () => {
                const approved = await approveDocument(
                  wf.host.pi,
                  wf.host.ctx,
                  "Approve feature breakdown",
                  renderSpec(contract),
                  { signal: wf.signal },
                );
                wf.signal.throwIfAborted();
                if (approved) return "";
                const input = await wf.host.ctx.ui.input(
                  "Feedback within the approved brief (empty stops execution)",
                  "Revise interfaces, ownership, or decomposition",
                  { signal: wf.signal },
                );
                wf.signal.throwIfAborted();
                if (!input?.trim())
                  throw new Error(
                    "Breakdown declined; implementation was not started",
                  );
                return input;
              },
            );
            if (!feedback) return contract;
            // Checkpoint feedback starts a fresh reviewed round.
            final = false;
          }
        });
        event(manifest.directory, "contract", {
          digest: digest(spec),
          items: spec.items.map(({ id, title, dependencies }) => ({
            id,
            title,
            dependencies,
          })),
        });
        // Each item is planned when its readiness wave is: once everything
        // it depends on is delivered, against that integrated tip. Planning
        // is part of implementation, not a phase before it.
        const queue = new PublicationQueue();
        const slots = new Slots(manifest.options.concurrency);
        const waves = new WavePlanner(
          runtime,
          spec,
          slots,
          frozen ? "fail" : "resolve",
        );
        // A run told to stop after the work in flight starts nothing new.
        const scheduled = (id: string) => {
          if (!control.scheduling()) throw new NotScheduled(id);
        };
        await runPhase(2, async () => {
          const outcomes = await runGraph({
            nodes: spec.items,
            // Every ready item enters at once, so a wave never waits for a
            // slot behind its own siblings; the slots bound the work instead.
            concurrency: Math.max(1, spec.items.length),
            signal: wf.signal,
            run: async (item) => {
              scheduled(item.id);
              const planned = await waves.plan(item);
              return slots.run(() => {
                scheduled(item.id);
                return executeItem(runtime, item, spec, planned, queue);
              });
            },
            onEvent: (update) => {
              // An objective run's blocker becomes its phase's open decision.
              const blocker =
                frozen &&
                update.type === "settled" &&
                update.outcome.status === "failed"
                  ? blockerOf(update.id, update.outcome.error)
                  : undefined;
              if (
                blocker !== undefined &&
                !events(manifest.directory).some(
                  (e) =>
                    e.type === "blocker" &&
                    (e.data as { item: string }).item === update.id,
                )
              )
                event(manifest.directory, "blocker", {
                  item: update.id,
                  reason: blocker,
                });
              event(
                manifest.directory,
                "item",
                update.type === "started"
                  ? update
                  : {
                      type: update.type,
                      id: update.id,
                      status:
                        update.outcome.status === "failed" &&
                        update.outcome.error instanceof ResolutionPending
                          ? "needs input"
                          : update.outcome.status,
                      detail:
                        update.outcome.status === "failed"
                          ? String(update.outcome.error)
                          : update.outcome.status === "blocked"
                            ? update.outcome.dependencies.join(", ")
                            : "",
                    },
              );
            },
          });
          wf.signal.throwIfAborted();
          const failures = [...outcomes.values()].flatMap((outcome) =>
            outcome.status === "failed" ? [outcome.error] : [],
          );
          // Independent work has finished; a wave whose planning needs the
          // human pauses the run now, and its dependents run after the
          // correction.
          for (const kind of [ManualRecovery, ResolutionPending])
            for (const error of failures)
              if (error instanceof kind) throw error;
          report.items = [...outcomes].map(([id, outcome]) => ({
            id,
            status: outcome.status,
            detail:
              outcome.status === "failed"
                ? String(outcome.error)
                : outcome.status === "blocked"
                  ? `Blocked by ${outcome.dependencies.join(", ")}`
                  : "",
          }));
        });
        const plans = waves.plans();
        // An objective's final acceptance judges the whole objective: only a
        // run that leaves every phase done runs it. Any other run reports
        // what it delivered, unjudged.
        if (
          frozen &&
          (!frozen.completes ||
            report.items.some((i) => i.status !== "succeeded"))
        ) {
          report.commit = await runtime.git.resolve(manifest.targetRef);
          report.status = report.items.every((i) => i.status === "succeeded")
            ? "complete"
            : "blocked";
          report.coverage = report.coverage.map((c) => ({
            ...c,
            evidence:
              "Final acceptance not run: phases of the objective remain",
          }));
          report.blockers = report.items
            .filter((i) => i.status !== "succeeded")
            .map((i) => `${i.id}: ${i.detail}`);
        } else
          await runPhase(3, async () => {
            for (
              let round = 0;
              round <= manifest.options.repairRounds;
              round++
            ) {
              const tip = await runtime.captureTip(`verification/tip-${round}`);
              const cwd = await runtime.snapshot(`verification-${round}`, tip);
              const checks = await runtime.verifySnapshot(
                cwd,
                tip,
                [
                  ...manifest.options.checks,
                  ...manifest.options.finalChecks,
                  ...spec.finalAcceptance,
                ],
                `final-${round}`,
              );
              const assessment = await runtime.stage(
                "verify",
                `verification/assessment-${round}`,
                cwd,
                { spec, plans, items: report.items, checks, commit: tip },
                verificationSchema,
                { brief: true },
              );
              report.commit = tip;
              report.branchVerified = checks.every((c) => c.ok);
              report.coverage = manifest.brief.content.requirements.map(
                (requirement) => {
                  const coverage = assessment.coverage.filter(
                    (c) => c.briefId === requirement.id,
                  );
                  const requirements = spec.requirements.filter((r) =>
                    r.briefIds.includes(requirement.id),
                  );
                  const items = spec.items.filter((i) =>
                    i.requirements.some((id) =>
                      requirements.some((r) => r.id === id),
                    ),
                  );
                  const delivered =
                    items.length > 0 &&
                    items.every((i) =>
                      report.items.some(
                        (result) =>
                          result.id === i.id && result.status === "succeeded",
                      ),
                    );
                  return {
                    briefId: requirement.id,
                    met:
                      coverage.length === 1 &&
                      coverage[0].met &&
                      delivered &&
                      report.branchVerified,
                    evidence:
                      coverage.length === 1
                        ? `${coverage[0].evidence}${delivered ? "" : "; required items lack integration evidence"}`
                        : "Missing or duplicate requirement assessment",
                  };
                },
              );
              report.blockers = [
                ...assessment.blockers,
                ...report.items
                  .filter((i) => i.status !== "succeeded")
                  .map((i) => `${i.id}: ${i.detail}`),
              ];
              if (
                report.branchVerified &&
                report.coverage.every((c) => c.met) &&
                !report.blockers.length
              ) {
                report.status = "complete";
                break;
              }
              if (
                round === manifest.options.repairRounds ||
                report.items.some((i) => i.status !== "succeeded")
              )
                break;
              const key = `final-repair-${round}`;
              const repairCwd = await runtime.snapshot(
                key,
                tip,
                runtime.branch(key),
              );
              if (!runtime.stageFinished(`${key}/repair`))
                await runtime.setup(repairCwd, key);
              const item: Item = {
                id: key,
                title: "Repair whole-feature verification",
                dependencies: [],
                files: spec.items.flatMap((i) => i.files),
                requirements: spec.requirements.map((r) => r.id),
                acceptance: [
                  ...manifest.options.checks,
                  ...manifest.options.finalChecks,
                  ...spec.finalAcceptance,
                ],
                integrationChecks: manifest.options.checks.map((c) => c.id),
              };
              const change = await runtime.stage(
                "repair",
                `${key}/repair`,
                repairCwd,
                {
                  spec,
                  item,
                  plan: plans,
                  commands: item.acceptance.map(agentCheck),
                  checks,
                  verification: { assessment },
                } satisfies RepairContext,
                repairSchema,
                { compose: repairPrompt, mutating: true },
              );
              const commit = await reviewAndCommit(
                runtime,
                key,
                repairCwd,
                tip,
                spec,
                item,
                plans,
                change,
              );
              await queue.run(() => publish(runtime, key, commit, spec, plans));
            }
            if (
              (await runtime.git.resolve(manifest.targetRef)) !== report.commit
            )
              throw new ManualRecovery("Orca tip changed after verification");
          });
      } catch (error) {
        if (
          wf.signal.aborted ||
          error instanceof ManualRecovery ||
          error instanceof ResolutionPending
        )
          throw error;
        report.blockers.push(errorMessage(error));
        report.commit = await runtime.git
          .resolve(manifest.targetRef)
          .catch(() => manifest.baseCommit);
        report.status = "blocked";
      }
      const history = events(manifest.directory);
      report.findings = history
        .filter((e) => e.type === "review")
        .map((e) => {
          const r = e.data as {
            key: string;
            round: number;
            findings: Review["findings"];
          };
          return { item: r.key, round: r.round, findings: r.findings };
        });
      report.cleanupErrors = history
        .filter((e) => e.type === "cleanup-error")
        .map((e) => JSON.stringify(e.data));
      report.retained = retainedWorktrees(manifest, history);
      saveReport(manifest, report);
      event(manifest.directory, "report-ready", { digest: digest(report) });
      return report;
    },
  });
}

export interface ActiveRun {
  manifest: Manifest;
  handle: WorkflowHandle<Report>;
  done: Promise<void>;
  /** Stops at the next checkpoint. */
  cancel(): void;
  /** Starts no new item; the ones in flight finish. */
  stopScheduling(): void;
  /** Whether `stopScheduling` was called. */
  schedulingStopped(): boolean;
}
export class OrcaController {
  readonly active = new Map<string, ActiveRun>();
  /**
   * The run this session last executed, while it drained waiting for the
   * user: the footer keeps saying so until a run starts again or the
   * request is gone.
   */
  private awaiting: { ctx: ExtensionContext; manifest: Manifest } | undefined;
  constructor(
    readonly pi: ExtensionAPI,
    readonly deps: ControllerDeps = {},
  ) {}
  /**
   * Clears the footer's `! orca needs input` once its run no longer waits on
   * the user, however that came about; a session's refresh calls it.
   */
  settleIndicator(): void {
    const awaiting = this.awaiting;
    if (awaiting === undefined || this.active.size > 0) return;
    try {
      if (view(awaiting.manifest).resolutions.length) return;
    } catch {
      /* unreadable records do not need the user any less */
      return;
    }
    this.awaiting = undefined;
    try {
      awaiting.ctx.ui.setStatus("orca", undefined);
    } catch {
      /* observer only */
    }
  }
  start(
    ctx: ExtensionContext,
    repo: Repository,
    manifest: Manifest,
    options: StartOptions = {},
  ): ActiveRun {
    if (this.active.has(manifest.id))
      throw new Error("Run already owned by this session");
    materialize(repo, manifest);
    const owner = acquireRunOwner(manifest);
    let access: ReturnType<typeof reserveUnoccupiedTarget>;
    try {
      if (archived(manifest)) throw new Error("Run is archived");
      access = reserveUnoccupiedTarget(manifest.repository, manifest.targetRef);
    } catch (error) {
      owner.release();
      throw error;
    }
    let handle: WorkflowHandle<Report>;
    let schedulingStopped = false;
    try {
      const history = events(manifest.directory);
      const terminal = terminalEvent(history);
      if (terminal) {
        const saved = readJson(
          path.join(manifest.directory, "report.json"),
          reportSchema,
        );
        const ready = history.findLast((e) => e.type === "report-ready")
          ?.data as { digest: string } | undefined;
        const phase = history.findLast((e) => e.type === "phase")?.data as
          | { phase: string }
          | undefined;
        const generated = history.findLast(
          (e) =>
            e.type === "stage-completed" &&
            /^spec\/revision-\d+$/.test((e.data as { key: string }).key),
        );
        if (
          (terminal.data as { status: string }).status !== "blocked" ||
          saved.status !== "blocked" ||
          saved.runId !== manifest.id ||
          saved.branch !== manifest.targetRef ||
          saved.commit !== manifest.baseCommit ||
          saved.items.length ||
          ready?.digest !== digest(saved) ||
          phase?.phase !== "Specification" ||
          !generated ||
          history.some((e) =>
            [
              "contract",
              "item",
              "committed",
              "integration",
              "delivered",
            ].includes(e.type),
          )
        )
          throw new Error(
            "Only specification-blocked runs with no implementation can be reopened for resolution",
          );
        const generatedData = generated.data as { key: string; digest: string };
        const candidate = readJson(
          path.join(
            manifest.directory,
            "verification",
            `${generatedData.key.replaceAll("/", "-")}.json`,
          ),
          recordedSpecSchema,
        );
        if (digest(candidate) !== generatedData.digest)
          throw new ManualRecovery("Rejected specification artifact changed");
        // A draft from before specs cited the brief's constraints and
        // direction: its journaled spec step no longer replays, so a new
        // revision could never start. Refuse before touching the records.
        if (!Check(specDraftSchema, candidate))
          throw new Error(
            "This run's specification predates specs that carry the brief's constraints and direction, so it cannot be reopened; start the feature again with /orca new",
          );
        let rejected = false;
        try {
          validateSpec(candidate, manifest.brief.content, manifest.options);
        } catch {
          rejected = true;
        }
        if (!rejected) {
          const key = generatedData.key.replace("revision-", "coverage-");
          const reviewed = history.findLast(
            (e) =>
              e.type === "stage-completed" &&
              (e.data as { key: string }).key === key,
          );
          if (reviewed) {
            const assessment = readJson(
              path.join(
                manifest.directory,
                "verification",
                `${key.replaceAll("/", "-")}.json`,
              ),
              assessmentSchema,
            );
            if (
              digest(assessment) !==
              (reviewed.data as { digest: string }).digest
            )
              throw new ManualRecovery(
                "Specification assessment artifact changed",
              );
            try {
              assertAssessment(assessment, manifest.brief.content);
            } catch {
              rejected = true;
            }
          }
        }
        if (!rejected)
          throw new Error(
            "No rejected specification to resolve; inspect the operational failure in the report",
          );
        // Preserve the terminal report and all old checkpoints. Replaying the
        // rejected candidate asks for a resolution before any new model revision.
        const archive = path.join(
          manifest.directory,
          "reports",
          `blocked-${digest(saved)}`,
        );
        if (
          fs.existsSync(`${archive}.json`) &&
          digest(readJson(`${archive}.json`, reportSchema)) !== digest(saved)
        )
          throw new ManualRecovery("Archived blocked report changed");
        writeJson(`${archive}.json`, saved);
        atomicText(`${archive}.md`, renderRunReport(manifest, saved));
        event(manifest.directory, "resolution-reopened", {
          reportDigest: digest(saved),
          archive: `${archive}.json`,
          revision: Number(generatedData.key.slice("spec/revision-".length)),
        });
      }
      const prior = history.findLast((e) => e.type === "workflow")?.data as
        | { journalFile: string }
        | undefined;
      let previousJournal: string | undefined;
      if (prior) {
        if (
          path.dirname(prior.journalFile) !==
          path.join(manifest.directory, "workflow")
        )
          throw new Error("Workflow storage identity mismatch");
        const journal = readDurableLines(prior.journalFile);
        const started = readJournal(prior.journalFile).some(
          (e) => e.type === "run_start",
        );
        if (journal.records.length && !started)
          throw new ManualRecovery(
            "Workflow journal has effects without its launch identity",
          );
        if (started) previousJournal = prior.journalFile;
        else {
          const lineage = history.findLast((e) => e.type === "workflow-lineage")
            ?.data as { directory: string } | undefined;
          // A stale lineage lock is taken over by the workflow itself.
          if (lineage && lockPresent(path.join(lineage.directory, "owner")))
            throw new Error(
              `Workflow allocation was interrupted with ownership at ${lineage.directory}; wait for its owner to drain`,
            );
        }
      }
      if (options.resolution) saveResolution(manifest, options.resolution);
      event(manifest.directory, "owner", { token: owner.token });
      handle = runWorkflow(
        { cwd: ctx.cwd, host: { pi: this.pi, ctx } },
        workflow(manifest, this.deps, {
          scheduling: () => !schedulingStopped,
        }),
        null,
        {
          cwd: manifest.repository,
          storageRoot: path.join(manifest.directory, "workflow"),
          previousJournal,
          onAllocated: (paths) => event(manifest.directory, "workflow", paths),
          onLineage: (lineage) =>
            event(manifest.directory, "workflow-lineage", lineage),
        },
      );
    } catch (error) {
      access.release();
      owner.release();
      throw error;
    }
    let cancelling = false;
    const cancel = () => {
      if (cancelling) return;
      cancelling = true;
      event(manifest.directory, "cancelling", { owner: owner.token });
      handle.kill();
    };
    const acknowledged = new Set<string>();
    let frame = 0;
    const poll = setInterval(() => {
      try {
        const control = path.join(manifest.directory, "control");
        for (const filename of fs.existsSync(control)
          ? fs.readdirSync(control).filter((f) => f.endsWith(".json"))
          : []) {
          const request = readJson(path.join(control, filename), controlSchema);
          if (
            request.runId !== manifest.id ||
            request.owner !== owner.token ||
            acknowledged.has(request.id)
          )
            continue;
          event(manifest.directory, "cancel-acknowledged", request);
          acknowledged.add(request.id);
          cancel();
        }
      } catch (error) {
        // Unreadable control evidence stops local work; it is never ignored.
        handle.kill();
        try {
          event(manifest.directory, "control-error", { error: String(error) });
        } catch {
          /* retained owner evidence */
        }
      }
      // The footer spinner only: `progress` has one publisher, the
      // workflow's refresh, which publishes when what it shows changes.
      try {
        ctx.ui.setStatus(
          "orca",
          runIndicator(
            view(manifest),
            frame++,
            manifest.objective ? { stopping: schedulingStopped } : undefined,
          ),
        );
      } catch {
        /* UI observers cannot alter durable execution */
      }
    }, 250);
    const done = (async () => {
      const result = await handle.wait();
      try {
        // Only a failed drain retains the reservation and ownership: after a
        // clean one nothing this run started is left, so even a result that
        // needs recovery releases them, with its reason in the journal.
        await handle.drain();
        const recovery =
          result.status === "failed" &&
          result.error.includes("manual recovery required:")
            ? result.error
            : undefined;
        if (recovery)
          event(manifest.directory, "recovery-required", {
            reason: recovery,
            owner: owner.token,
          });
        event(manifest.directory, "drained", {
          owner: owner.token,
          result: result.status,
        });
        if (result.status === "completed")
          event(manifest.directory, "terminal", {
            status: result.value.status,
            commit: result.value.commit,
            report: path.join(manifest.directory, "report.md"),
          });
        else event(manifest.directory, "interrupted", result);
        access.release();
        owner.release();
        // An objective's run is told about by the objective's executor,
        // after its drain to the fast-forward.
        if (!manifest.objective)
          try {
            const pending = view(manifest).resolutions;
            const branch = manifest.targetRef.replace(/^refs\/heads\//, "");
            const report = `${manifest.directory}/report.md`;
            const resume = `Select ${manifest.id} with /orca list and ask to continue`;
            if (result.status === "completed") {
              const status = runStatus(view(manifest));
              orcaNotice(
                this.pi,
                [
                  `Run ${status.word} · ${branch}`,
                  report,
                  status.kind === "done"
                    ? `Check it out with /worktree add ${branch}`
                    : (result.value.blockers[0]?.split("\n")[0].slice(0, 240) ??
                      "Inspect the report for unmet requirements"),
                ].join("\n"),
                noticeLevel(status),
              );
            } else if (pending.length) {
              const status = statusRow("needs-input");
              orcaNotice(
                this.pi,
                [
                  `Run ${status.word} · ${branch}`,
                  ...pending.map(
                    (request) =>
                      `${phaseName(request.phase)}: ${request.reason}`,
                  ),
                  `Select ${manifest.id} with /orca list, then use /orca retry`,
                ].join("\n"),
                noticeLevel(status),
              );
            } else {
              const status = statusRow("interrupted");
              orcaNotice(
                this.pi,
                recovery
                  ? `Run ${status.word} · ${branch}\n${recovery}\n${resume}`
                  : `Run ${status.word} · ${branch}\n${resume}`,
                noticeLevel(status),
              );
            }
          } catch {
            /* observer only */
          }
      } finally {
        clearInterval(poll);
        this.active.delete(manifest.id);
        const awaiting =
          !cancelling &&
          !fs.existsSync(path.join(manifest.directory, "owner")) &&
          view(manifest).resolutions.length > 0;
        if (awaiting) {
          try {
            this.deps.onResolution?.(ctx, repo, manifest);
          } catch {
            /* observer only */
          }
        }
        // A run that waits for the user keeps saying so after it drains.
        if (awaiting) this.awaiting = { ctx, manifest };
        try {
          ctx.ui.setStatus(
            "orca",
            awaiting ? runIndicator(view(manifest), 0) : undefined,
          );
        } catch {
          /* observer only */
        }
      }
    })();
    void done.catch((error) => {
      try {
        orcaNotice(
          this.pi,
          `Recovery required\n${errorMessage(error)}`,
          "error",
        );
      } catch {
        /* observer only */
      }
    });
    const active: ActiveRun = {
      manifest,
      handle,
      done,
      cancel,
      stopScheduling: () => {
        schedulingStopped = true;
      },
      schedulingStopped: () => schedulingStopped,
    };
    this.active.set(manifest.id, active);
    // Its own indicator takes the footer from here.
    this.awaiting = undefined;
    return active;
  }
  async stopAll(): Promise<void> {
    const active = [...this.active.values()];
    for (const run of active) run.cancel();
    await Promise.all(active.map((run) => run.done));
  }
}
