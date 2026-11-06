import { type Static, Type } from "typebox";
import { runGraph } from "../../core/scheduler/api.ts";
import {
  attributeObjections,
  type Item,
  planSchema,
  reconciliationSchema,
  type Spec,
  VERSION,
} from "./contracts.ts";
import { type Delivery, verifyReceipt } from "./pipeline.ts";
import { resolveBlocker } from "./resolution.ts";
import type { Runtime } from "./runtime.ts";
import { event, events } from "./store.ts";

/**
 * At most `size` bodies run at once; the rest wait in arrival order. A body
 * must never wait on another slot, or a full set of holders deadlocks.
 */
export class Slots {
  private free: number;
  private readonly waiting: Array<() => void> = [];
  constructor(size: number) {
    if (!Number.isInteger(size) || size < 1)
      throw new Error("slot count must be a positive integer");
    this.free = size;
  }
  async run<T>(body: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await body();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}

/**
 * A readiness wave: the items that depend on exactly the same items, so they
 * become ready at the same moment, when the last of those is delivered, and
 * are blocked together when one of them fails. Its label joins its item IDs
 * in spec order (`W2+W3`). Grouping by dependencies rather than by when
 * deliveries happened to land keeps a wave, and every step keyed by it, the
 * same when a resumed run replays deliveries in another order.
 */
export interface Wave {
  label: string;
  items: Item[];
}
export function readinessWaves(items: readonly Item[]): Wave[] {
  const waves = new Map<string, Item[]>();
  for (const item of items) {
    const key = JSON.stringify([...new Set(item.dependencies)].sort());
    waves.set(key, [...(waves.get(key) ?? []), item]);
  }
  return [...waves.values()].map((members) => ({
    label: members.map((item) => item.id).join("+"),
    items: members,
  }));
}

export const plansSchema = Type.Array(
  Type.Union([
    Type.Object({
      id: Type.String(),
      plan: planSchema,
      objections: Type.Optional(Type.Array(Type.String())),
    }),
    Type.Object({ id: Type.String(), failure: Type.String() }),
  ]),
);
/** One item's accepted plan, and the reconciliation objections it carries into its build. */
export interface PlanEntry {
  id: string;
  plan: Static<typeof planSchema>;
  objections?: string[];
}
/** What an item builds from: its plan, and the tip and worktree its wave planned it in. */
export interface PlannedItem {
  plan: PlanEntry;
  /** The integrated tip the wave was planned against, which the item builds on. */
  tip: string;
  /** The item's own worktree, checked out at `tip` on its branch. */
  cwd: string;
  /** Every plan of the item's wave, for a conflict repair at its publication. */
  wave: PlanEntry[];
}

/**
 * Plans the spec's items one readiness wave at a time, each wave once, the
 * first time one of its items asks. A wave is planned in its items' own
 * worktrees, checked out at the integrated tip after its dependencies were
 * delivered: the code the items build on. Plans run in parallel and are
 * reconciled against each other only when the wave has two or more.
 * Planner failures and blockers get one automatic replan of the wave, then
 * the human; a reconciliation conflict that survives its replan rides on the
 * plans into implementation and review instead.
 */
/**
 * A wave whose planners failed or reported blockers again after its
 * automatic replan, in an objective's run: no human waits on it mid-run.
 * `troubles` names each item that failed or declared a blocker, with why.
 */
export class WaveBlocked extends Error {
  constructor(
    readonly wave: string,
    readonly troubles: ReadonlyMap<string, string>,
  ) {
    super(
      `Planning ${wave} failed again after its replan: ${[...troubles.values()].join("; ")}`,
    );
    this.name = "WaveBlocked";
  }
}

export class WavePlanner {
  private readonly waveOf = new Map<string, Wave>();
  private readonly planned = new Map<string, Promise<PlannedItem[]>>();
  private readonly settled = new Map<string, PlanEntry>();
  /**
   * `blockers`: what a wave whose planners still fail after the replan
   * does: ask the human (`resolve`, a run's) or fail its items (`fail`, an
   * objective's run, whose blocked phases become open decisions).
   */
  constructor(
    private readonly runtime: Runtime,
    private readonly spec: Spec,
    private readonly slots: Slots,
    private readonly blockers: "resolve" | "fail" = "resolve",
  ) {
    for (const wave of readinessWaves(spec.items))
      for (const item of wave.items) this.waveOf.set(item.id, wave);
  }
  /** `item`'s plan, planning its wave if no sibling has asked yet. */
  async plan(item: Item): Promise<PlannedItem> {
    const wave = this.waveOf.get(item.id);
    if (!wave) throw new Error(`Unknown work item ${item.id}`);
    let planning = this.planned.get(wave.label);
    if (!planning) {
      planning = this.planWave(wave);
      this.planned.set(wave.label, planning);
    }
    const planned = (await planning).find((p) => p.plan.id === item.id);
    if (!planned) throw new Error(`Planning returned no plan for ${item.id}`);
    return planned;
  }
  /** Every plan made so far, in spec order. */
  plans(): PlanEntry[] {
    return this.spec.items.flatMap((item) => {
      const entry = this.settled.get(item.id);
      return entry ? [entry] : [];
    });
  }
  private delivered(id: string): Delivery | undefined {
    return events(this.runtime.manifest.directory).findLast(
      (e) => e.type === "delivered" && (e.data as Delivery).item === id,
    )?.data as Delivery | undefined;
  }
  private async planWave(wave: Wave): Promise<PlannedItem[]> {
    const { runtime } = this;
    const members = wave.items;
    const ids = members.map((item) => item.id);
    // A wave shares its dependencies: their deliveries are checked once.
    for (const dependency of members[0].dependencies) {
      const evidence = this.delivered(dependency);
      if (!evidence)
        throw new Error(
          `Missing prerequisite integration receipt ${dependency}`,
        );
      await verifyReceipt(runtime, evidence);
    }
    const tip = await runtime.captureTip(`plans/${wave.label}/tip`);
    // An item delivered before a resume has no worktree left to plan in;
    // its journaled plans replay without one.
    const cwds = await Promise.all(
      members.map((item) =>
        this.delivered(item.id)
          ? runtime.worktreePath(item.id)
          : this.slots.run(() =>
              runtime.snapshot(item.id, tip, runtime.branch(item.id)),
            ),
      ),
    );
    const accepted = await this.reconciled(wave, ids, tip, cwds);
    for (const entry of accepted) this.settled.set(entry.id, entry);
    return accepted.map((entry) => ({
      plan: entry,
      tip,
      cwd: cwds[ids.indexOf(entry.id)],
      wave: accepted,
    }));
  }
  private async reconciled(
    wave: Wave,
    ids: string[],
    tip: string,
    cwds: string[],
  ): Promise<PlanEntry[]> {
    const { runtime, spec } = this;
    const { manifest, wf } = runtime;
    const members = wave.items;
    let feedback: unknown = null;
    for (let revision = 0; ; revision++) {
      const plans = await wf.step(
        {
          id: `plans/${wave.label}/barrier-${revision}`,
          version: VERSION,
          input: Type.Unknown(),
          output: plansSchema,
          maxAttempts: Number.MAX_SAFE_INTEGER,
          recovery: {
            kind: "reconcile",
            reconcile: async (_p, _input, previous) =>
              previous.status === "completed"
                ? {
                    action: "completed",
                    value: previous.output as Static<typeof plansSchema>,
                  }
                : { action: "restart" },
          },
        },
        { spec, wave: ids, tip, cwds, feedback },
        async () => {
          const outcomes = await runGraph({
            // Planners see their item's real dependencies, already delivered
            // into their checkout; the wave's plans run side by side.
            nodes: members.map((item, index) => ({
              id: item.id,
              dependencies: [],
              item,
              cwd: cwds[index],
            })),
            concurrency: members.length,
            signal: wf.signal,
            run: ({ item, cwd }) =>
              this.slots.run(() =>
                runtime.stage(
                  "plan",
                  `${item.id}/plan-${revision}`,
                  cwd,
                  { spec, item, tip, feedback },
                  planSchema,
                  { brief: false },
                ),
              ),
          });
          return [...outcomes].map(([id, outcome]) => ({
            id,
            ...(outcome.status === "succeeded"
              ? { plan: outcome.value }
              : {
                  failure: String(
                    outcome.status === "failed"
                      ? outcome.error
                      : outcome.status,
                  ),
                }),
          }));
        },
      );
      const troubles = plans.flatMap((p) =>
        "failure" in p
          ? [`${p.id}: ${p.failure}`]
          : p.plan.blockers.map((blocker) => `${p.id}: ${blocker}`),
      );
      // Reconciliation's subject is what no single planner could see: a
      // one-item wave has nothing to reconcile against, and a round that is
      // replanning anyway reconciles its replacements instead.
      const reconciliation =
        troubles.length || plans.length < 2
          ? { clean: true, issues: [] }
          : await this.slots.run(() =>
              runtime.stage(
                "reconcile",
                `plans/${wave.label}/reconcile-${revision}`,
                cwds[0],
                {
                  spec,
                  plans,
                  prior: feedback,
                  instructions:
                    "Plan reconciliation: these plans are one readiness wave, planned together against the same integrated tip. Report only conflicts between these plans or with a contract the spec defines.",
                },
                reconciliationSchema,
                { brief: false },
              ),
            );
      const accepted = plans.flatMap((p) => ("plan" in p ? [p] : []));
      if (!troubles.length && reconciliation.clean) return accepted;
      const reason =
        [...reconciliation.issues, ...troubles].join("\n\n") ||
        "Plan reconciliation reported unclean without issues";
      if (!troubles.length && revision > 0) {
        // A second dirty pass no longer blocks: each item builds carrying
        // the objection, and its bounded review → fix loop — gated on
        // critical/high — decides against real code.
        const objections = attributeObjections(reconciliation.issues, ids);
        event(manifest.directory, "plan-objections", {
          wave: ids,
          objections,
        });
        return accepted.map((p) =>
          objections[p.id]?.length ? { ...p, objections: objections[p.id] } : p,
        );
      }
      feedback = { assessment: reconciliation, plans, reason };
      event(manifest.directory, "plan-amendment", {
        wave: ids,
        assessment: reconciliation,
        plans,
        reason,
      });
      // Planner failures and declared blockers get one automatic replan,
      // then the human: they need scope, graph or ownership changes.
      if (revision > 0 && this.blockers === "fail")
        throw new WaveBlocked(
          wave.label,
          new Map(
            plans.flatMap((p) =>
              "failure" in p
                ? [[p.id, p.failure] as const]
                : p.plan.blockers.length
                  ? [[p.id, p.plan.blockers.join("; ")] as const]
                  : [],
            ),
          ),
        );
      if (revision > 0) {
        const resolution = await resolveBlocker(runtime, {
          id: `plans-${ids[0]}-${revision}`,
          phase: "Planning",
          reason,
          context: { spec, wave: ids, tip, reconciliation, plans },
        });
        feedback = {
          assessment: reconciliation,
          plans,
          reason,
          resolution,
        };
      }
    }
  }
}
