import { Check, Errors } from "typebox/value";
import { type Command, safeFile } from "./contracts.ts";
import { commandIdentity } from "./documents.ts";
import {
  copyId,
  countedAcceptance,
  type Decision,
  type DesignPoint,
  droppedOrigin,
  holdsNow,
  type InstalledPlan,
  idNumber,
  isEnded,
  isVerifyRuling,
  keptPhases,
  type Objective,
  type Phase,
  type PlanDraft,
  phaseSequence,
  phaseStateProblems,
  planDraftSchema,
  ranOf,
  type SpikeReference,
} from "./objective.ts";

/**
 * The planning gate's validation: the run spec's old validation rules restated for
 * phases, plus the replanning rules. Every failure is a typed refusal the
 * planner gets back; all of them are collected, not just the first.
 */
export type PlanRule =
  /** The proposal does not match the plan schema. */
  | "schema"
  /** A phase id, acceptance check id, file, dependency or citation repeats. */
  | "duplicate"
  | "check-collision"
  /** A phase's state fields disagree (done without a commit, …). */
  | "phase-state"
  /** A citation names a requirement, constraint, decision or design point the objective lacks. */
  | "unknown-reference"
  /** A phase or citation cites a decision that is not decided. */
  | "undecided-decision"
  /** A requirement or constraint no phase or citation covers. */
  | "uncited"
  /** A planned phase with no files, or realizing no requirement, decision or design point. */
  | "empty-phase"
  /** A file path that is absolute, escapes, globs or names `.git`/`.pi`. */
  | "unsafe-path"
  /** A done phase is not copied unchanged, but for the decision that drops it now. */
  | "done-changed"
  /** A done phase is dropped by what is no decided decision of the user's. */
  | "dropped-decision"
  /** A phase still to be done depends on one that is dropped. */
  | "dropped-dependency"
  /** A fix phase still to be done has a copy of a command that only a dropped phase asked for. */
  | "dropped-copy"
  /** A phase retires what is no check of the project or an earlier phase, one of several ids of a command, or what it or the plan's end still runs. */
  | "retired-check"
  /** Every phase is dropped. */
  | "nothing-left"
  /** An active phase is not copied unchanged. */
  | "active-changed"
  /** A phase blocked on an undecided decision is not copied unchanged. */
  | "blocked-changed"
  /** A phase blocked on a decided decision is not rewritten as pending under its id. */
  | "blocked-not-reopened"
  /** An attempted phase is dropped while its work may remain in the worktree. */
  | "attempted-dropped"
  /** A phase's state is not one replanning can give it. */
  | "state-changed"
  /** An existing phase's source or executor is rewritten. */
  | "provenance-changed"
  /** New ids do not continue the sequence, or reuse a given one. */
  | "id-sequence"
  /** A dependency points at a phase that is not earlier in the file. */
  | "dependency-order"
  /** A decision is open. */
  | "open-decision";
export interface PlanRefusal {
  rule: PlanRule;
  message: string;
  phase?: string;
  ref?: string;
}
export interface PlanContext {
  objective: Objective;
  decisions: readonly Decision[];
  /** The installed plan being replanned; none for the first plan. */
  previous?: InstalledPlan;
  /** The spikes the design points and decisions rest on, for the planner to read. */
  spikes?: readonly SpikeReference[];
  /**
   * Attempted phases whose work may remain in a worktree. Omitted, every
   * attempted phase not done is assumed to have some: the caller narrows it
   * when it can see the worktrees.
   */
  residue?: ReadonlySet<string>;
  /**
   * The new phase the loop adds ad hoc (`/obj start <instructions>`): it
   * comes from the loop (`source: "loop"`, or `"verify"` for the fix phase
   * of a failed final acceptance) rather than the planner.
   */
  adHoc?: string;
  checks?: readonly Command[];
}
export type PlanVerdict =
  | { ok: true; plan: PlanDraft }
  | { ok: false; refusals: PlanRefusal[] };

/** JSON with sorted keys: equal values give equal strings whatever the key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => a.localeCompare(b)),
        )
      : v,
  );
}
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);
function repeats(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const v of values) (seen.has(v) ? repeated : seen).add(v);
  return [...repeated];
}
/** An attempted phase: an executor has started it. */
export function attempted(phase: Phase): boolean {
  return phase.executor !== undefined;
}

/**
 * Validates a planning pass's proposal against the objective, its decisions
 * and the installed plan it replaces.
 */
export function validatePlan(
  value: unknown,
  context: PlanContext,
): PlanVerdict {
  if (!Check(planDraftSchema, value))
    return {
      ok: false,
      refusals: [
        {
          rule: "schema",
          message: `The plan does not match its schema: ${Errors(
            planDraftSchema,
            value,
          )
            .slice(0, 3)
            .map((e) => `${e.instancePath || "/"} ${e.message}`)
            .join("; ")}`,
        },
      ],
    };
  const plan = value as PlanDraft;
  const kept = keptPhases(plan);
  const refusals: PlanRefusal[] = [];
  const refuse = (
    rule: PlanRule,
    message: string,
    where: { phase?: string; ref?: string } = {},
  ) => refusals.push({ rule, message, ...where });
  const { objective, decisions, previous } = context;
  for (const c of [
    // Those of a dropped phase do not run any more.
    ...kept.flatMap((p) => countedAcceptance(plan, p, context.checks ?? [])),
    ...plan.finalAcceptance,
  ]) {
    // A start says it of an ad-hoc phase in its own words.
    const other = context.adHoc
      ? undefined
      : context.checks?.find((check) => check.id === c.id);
    if (other && !same([c.command, c.args], [other.command, other.args]))
      refuse(
        "check-collision",
        `Check ${c.id} conflicts with the repository: ${JSON.stringify([c.command, ...c.args])} vs ${JSON.stringify([other.command, ...other.args])}`,
        { ref: c.id },
      );
  }
  const decisionOf = new Map(decisions.map((d) => [d.id, d]));
  const before = new Map((previous?.phases ?? []).map((p) => [p.id, p]));
  const proposed = new Map(plan.phases.map((p) => [p.id, p]));

  // Ids, checks and per-phase lists repeat nothing.
  for (const id of repeats(plan.phases.map((p) => p.id)))
    refuse("duplicate", `Phase id ${id} appears more than once`, { phase: id });
  for (const id of repeats([
    ...plan.finalAcceptance.map((c) => c.id),
    ...plan.phases.flatMap((p) => p.acceptance.map((c) => c.id)),
  ]))
    refuse("duplicate", `Acceptance check id ${id} appears more than once`, {
      ref: id,
    });
  for (const phase of plan.phases)
    for (const [label, list] of [
      ["file", phase.files],
      ["dependency", phase.dependencies],
      ["requirement", phase.requirements],
      ["decision", phase.decisions],
      ["design point", phase.design],
      ["retired check", (phase.retires ?? []).map((r) => r.check)],
    ] as const)
      for (const id of repeats(list))
        refuse("duplicate", `${phase.id} lists ${label} ${id} twice`, {
          phase: phase.id,
          ref: id,
        });

  for (const phase of plan.phases)
    for (const problem of phaseStateProblems(phase))
      refuse("phase-state", problem, { phase: phase.id });

  // Replanning: what each previous phase may become.
  /** Phases the planner wrote, as opposed to ones it had to carry over. */
  const written = new Set<string>();
  const held = new Set<string>();
  for (const old of previous?.phases ?? []) {
    const now = proposed.get(old.id);
    const decision = old.blockedOn ? decisionOf.get(old.blockedOn) : undefined;
    if (old.state === "done") {
      // It may be dropped now, which is all that ever changes in one.
      const drops = old.dropped === undefined ? now?.dropped : undefined;
      const { dropped: _, ...rest } = now ?? {};
      if (!now || !same(drops === undefined ? now : rest, old))
        refuse(
          "done-changed",
          old.dropped === undefined
            ? `Done phase ${old.id} must be copied unchanged`
            : `${old.id} was dropped by ${old.dropped} and must be copied unchanged: to have its work back, plan a new phase`,
          {
            phase: old.id,
          },
        );
      if (drops !== undefined) {
        const by = decisionOf.get(drops);
        const why = !by
          ? "which does not exist"
          : by.state !== "decided"
            ? `which is ${by.state}`
            : by.own || isVerifyRuling(by)
              ? "which Orca decided in a build: only a decision of the user's drops finished work"
              : undefined;
        if (why)
          refuse(
            "dropped-decision",
            `${old.id} cannot be dropped by ${drops}, ${why}`,
            { phase: old.id, ref: drops },
          );
      }
    } else if (old.state === "active") {
      if (!now || !same(now, old))
        refuse(
          "active-changed",
          `Active phase ${old.id} must be copied unchanged`,
          { phase: old.id },
        );
    } else if (old.state === "blocked" && decision?.state !== "decided") {
      // Kept, even if changed, it holds its decision open; dropped, it does not.
      if (now && old.blockedOn) held.add(old.blockedOn);
      if (!now || !same(now, old))
        refuse(
          "blocked-changed",
          `${old.id} is blocked on ${old.blockedOn}, which is not decided: it must stay as it is`,
          { phase: old.id, ref: old.blockedOn },
        );
    } else if (old.state === "blocked") {
      if (now?.state !== "pending")
        refuse(
          "blocked-not-reopened",
          `${old.id} was blocked on ${old.blockedOn}, now decided: rewrite it as pending under ${old.id}`,
          { phase: old.id, ref: old.blockedOn },
        );
      if (now) written.add(old.id);
    } else if (!now) {
      const remains = context.residue
        ? context.residue.has(old.id)
        : attempted(old);
      if (attempted(old) && remains)
        refuse(
          "attempted-dropped",
          `${old.id} was attempted and its work may remain in the worktree: it cannot be dropped`,
          { phase: old.id },
        );
    } else {
      if (now.state !== "pending")
        refuse("state-changed", `Pending phase ${old.id} must stay pending`, {
          phase: old.id,
        });
      written.add(old.id);
    }
    if (
      now &&
      written.has(old.id) &&
      (now.source !== old.source ||
        !same(now.executor, old.executor) ||
        now.retryDecision !== old.retryDecision)
    )
      refuse(
        "provenance-changed",
        `${old.id} keeps its source and executor when rewritten`,
        { phase: old.id },
      );
  }

  // New phases continue the sequence and start pending, from the plan.
  const sequence = phaseSequence(previous);
  const fresh = plan.phases.filter((p) => !before.has(p.id));
  for (const phase of fresh) {
    written.add(phase.id);
    const adHoc = phase.id === context.adHoc;
    const source = adHoc ? "loop" : "plan";
    if (
      phase.state !== "pending" ||
      (phase.source === "plan") === adHoc ||
      phase.executor ||
      phase.retryDecision
    )
      refuse(
        "state-changed",
        `New phase ${phase.id} must be pending, from the ${source}, with no executor`,
        { phase: phase.id },
      );
    if (idNumber(phase.id) <= sequence)
      refuse(
        "id-sequence",
        `${phase.id} was already given: new phases start at P${sequence + 1}`,
        { phase: phase.id },
      );
  }
  const numbers = fresh
    .map((p) => idNumber(p.id))
    .filter((n) => n > sequence)
    .sort((a, b) => a - b);
  const gap = numbers.find((n, i) => n !== sequence + i + 1);
  if (gap !== undefined && new Set(numbers).size === numbers.length)
    refuse(
      "id-sequence",
      `New phase ids must run P${sequence + 1}…P${sequence + numbers.length} without gaps; found P${gap}`,
      { phase: `P${gap}` },
    );

  // Dependencies only on earlier phases.
  const earlier = new Set<string>();
  /** Every phase each one depends on, directly or not. */
  const ancestors = new Map<string, Set<string>>();
  for (const phase of plan.phases) {
    const reach = new Set<string>();
    for (const dependency of phase.dependencies) {
      if (!earlier.has(dependency))
        refuse(
          "dependency-order",
          `${phase.id} depends on ${dependency}, which is not an earlier phase`,
          { phase: phase.id, ref: dependency },
        );
      reach.add(dependency);
      for (const a of ancestors.get(dependency) ?? []) reach.add(a);
    }
    ancestors.set(phase.id, reach);
    earlier.add(phase.id);
  }

  // What is still to be done is built on what stays. What is done already
  // may have been built on a phase that is dropped now, and what comes after
  // that one builds on it as it stands: only a direct dependency is refused.
  const gone = new Map(
    plan.phases.flatMap((p) => (p.dropped ? [[p.id, p.dropped] as const] : [])),
  );
  for (const phase of plan.phases) {
    // One marked as dropped before it is done is refused for that.
    if (phase.state === "done" || phase.dropped) continue;
    // It may not be rewritten yet: the user decides that first.
    const waits = (id: string) =>
      phase.blockedOn && held.has(phase.blockedOn)
        ? `, and stays as it is until ${phase.blockedOn} is decided: decide that before ${id} is dropped`
        : undefined;
    for (const id of phase.dependencies) {
      const by = gone.get(id);
      if (by !== undefined)
        refuse(
          "dropped-dependency",
          `${phase.id} depends on ${id}, which ${by} drops${waits(id) ?? ""}`,
          { phase: phase.id, ref: id },
        );
    }
    // An ad-hoc insertion writes one phase: another is refused as it is begun.
    if (context.adHoc && phase.id !== context.adHoc) continue;
    for (const c of phase.acceptance) {
      const from = droppedOrigin(plan, phase, c, context.checks ?? []);
      if (from)
        refuse(
          "dropped-copy",
          `${phase.id} still has to pass ${c.id}, its copy of a check of ${from.id}, which ${from.dropped} drops${
            waits(from.id) ??
            `: rewrite ${phase.id} without it${attempted(phase) ? ". It was attempted, so it stays in the plan with a check of its own" : `, or leave ${phase.id} out when nothing else is left for it`}`
          }`,
          { phase: phase.id, ref: c.id },
        );
    }
  }
  // What a phase retires ran before it, and nothing asks for it as it ends.
  const ends = new Map<string, string[]>();
  for (const [at, phase] of plan.phases.entries()) {
    if (phase.dropped) continue;
    // Of one that is carried over only the plan's end may be new. One added in
    // a build is not the planner's, who wrote the others for what was there.
    const fresh = !context.adHoc && written.has(phase.id);
    const before = [
      ...(context.checks ?? []),
      // One that is done ran before it, wherever this plan puts it.
      ...kept
        .filter((p) => p.state === "done" || plan.phases.indexOf(p) < at)
        .flatMap((p) => countedAcceptance(plan, p, context.checks ?? [])),
    ];
    const retired = (phase.retires ?? []).map((r) => r.check);
    for (const { check: id, ran } of phase.retires ?? []) {
      const [head = "", ...args] = ran;
      const named = before.filter((c) => c.id === id);
      const command = fresh
        ? named.find(
            (c) =>
              commandIdentity(c) ===
                commandIdentity({ ...c, command: head, args }) ||
              // A check of the project is one line, and may be named by that.
              (context.checks?.includes(c) &&
                !args.length &&
                c.args.at(-1) === head),
          )
        : { id, command: head, args, timeout: 0 };
      const wrong = (why: string) =>
        refuse("retired-check", `${phase.id} retires ${id}, ${why}`, {
          phase: phase.id,
          ref: id,
        });
      if (!command) {
        wrong(
          named.length
            ? `which runs ${named.map((c) => JSON.stringify(ranOf(c))).join(" and ")} and not ${JSON.stringify(ran)}, the \`ran\` of that entry: name it only where what it runs now is what ends, and leave it out otherwise`
            : "which no phase before it and no check of the project has",
        );
        continue;
      }
      ends.set(`${phase.id} ${id}`, ranOf(command));
      const alike = (c: Command) =>
        commandIdentity(c) === commandIdentity(command);
      const still = [
        ...(fresh ? phase.acceptance : []),
        ...plan.finalAcceptance,
      ].find(alike);
      if (still && !context.adHoc)
        wrong(
          `and ${still.id} of ${plan.finalAcceptance.includes(still) ? "the final acceptance" : "the same phase"} still runs it`,
        );
      // Asked for after that it would be left out at the end without a word.
      for (const later of kept)
        if (
          (context.adHoc
            ? later.id === context.adHoc
            : written.has(later.id)) &&
          (phase.state === "done" || plan.phases.indexOf(later) > at)
        )
          for (const c of later.acceptance)
            if (
              isEnded([{ check: id, ran: ranOf(command) }], { ...c, id }) &&
              (c.id === id ||
                (later.source === "verify" && c.id === copyId(later.id, id)))
            )
              refuse(
                "retired-check",
                `${later.id} asks for ${c.id}, which ${phase.id} ended${c.id === id ? ": leave it out, or give it another id where that is there again" : ": leave it out"}`,
                { phase: later.id, ref: c.id },
              );
      const others = before.filter((c) => alike(c) && !retired.includes(c.id));
      if (fresh && others.length)
        wrong(
          `and ${[...new Set(others.map((c) => c.id))].join(", ")} runs the very same command: name every id of it`,
        );
    }
  }
  if (plan.phases.length && !kept.length)
    refuse(
      "nothing-left",
      "Every phase is dropped, so nothing is left to deliver",
    );

  // What the planner wrote cites what exists and is decided.
  const requirements = new Set(objective.requirements.map((r) => r.id));
  const constraints = new Set(objective.constraints.map((c) => c.id));
  const design = new Set(objective.design.map((g) => g.id));
  const citeDecision = (id: string, where: string, phase?: string) => {
    const decision = decisionOf.get(id);
    if (!decision)
      refuse("unknown-reference", `${where} cites unknown decision ${id}`, {
        phase,
        ref: id,
      });
    else if (isVerifyRuling(decision))
      refuse(
        "unknown-reference",
        `${where} cites ${id}, a ruling on a failed final acceptance: it is no direction`,
        { phase, ref: id },
      );
    else if (decision.own?.replaced)
      refuse(
        "unknown-reference",
        `${where} cites ${id}, which holds no more: ${holdsNow(decisions, decision).id} took its place`,
        { phase, ref: id },
      );
    else if (decision.state !== "decided")
      refuse(
        "undecided-decision",
        `${where} cites ${id}, which is ${decision.state}`,
        { phase, ref: id },
      );
  };
  for (const phase of plan.phases.filter((p) => written.has(p.id))) {
    for (const id of phase.requirements)
      if (!requirements.has(id))
        refuse(
          "unknown-reference",
          `${phase.id} cites unknown requirement ${id}`,
          { phase: phase.id, ref: id },
        );
    for (const id of phase.decisions) citeDecision(id, phase.id, phase.id);
    // An ad-hoc insertion writes one phase: the others keep what they cited,
    // a point removed since included, which their items mark as removed.
    const cited =
      context.adHoc && phase.id !== context.adHoc ? [] : phase.design;
    for (const id of cited)
      if (!design.has(id))
        refuse(
          "unknown-reference",
          `${phase.id} cites unknown design point ${id}`,
          { phase: phase.id, ref: id },
        );
    if (phase.source === "plan" && !phase.files.length)
      refuse("empty-phase", `${phase.id} owns no files`, { phase: phase.id });
    if (
      phase.source === "plan" &&
      !phase.requirements.length &&
      !phase.decisions.length &&
      !phase.design.length
    )
      refuse(
        "empty-phase",
        `${phase.id} realizes no requirement, decision or design point`,
        { phase: phase.id },
      );
    for (const file of phase.files)
      if (!safeFile(file))
        refuse("unsafe-path", `${phase.id} owns unsafe path ${file}`, {
          phase: phase.id,
          ref: file,
        });
  }
  for (const [kind, entries] of [
    ["Constraint", plan.constraints],
    ["Direction", plan.direction],
  ] as const)
    for (const entry of entries) {
      for (const id of repeats(entry.cites))
        refuse("duplicate", `${kind} "${entry.text}" cites ${id} twice`, {
          ref: id,
        });
      for (const id of entry.cites)
        if (id.startsWith("C")) {
          if (!constraints.has(id))
            refuse(
              "unknown-reference",
              `${kind} "${entry.text}" cites unknown constraint ${id}`,
              { ref: id },
            );
        } else citeDecision(id, `${kind} "${entry.text}"`);
    }

  // Every requirement and constraint is cited.
  for (const r of objective.requirements)
    if (!kept.some((p) => p.requirements.includes(r.id))) {
      const were = plan.phases.filter((p) => p.requirements.includes(r.id));
      refuse(
        "uncited",
        were.length
          ? `Only ${were.map((p) => p.id).join(", ")}, dropped now, realized requirement ${r.id}: another phase has to, unless the requirement goes from the spec: ${r.text}`
          : `No phase realizes requirement ${r.id}: ${r.text}`,
        { ref: r.id },
      );
    }
  for (const c of objective.constraints)
    if (
      ![...plan.constraints, ...plan.direction].some((e) =>
        e.cites.includes(c.id),
      )
    )
      refuse("uncited", `No plan entry cites constraint ${c.id}: ${c.text}`, {
        ref: c.id,
      });

  // No decision is open, but the ones held phases wait on.
  for (const d of decisions)
    if (d.state === "open" && !held.has(d.id))
      refuse("open-decision", `Decision ${d.id} is open: ${d.question}`, {
        ref: d.id,
      });

  if (refusals.length) return { ok: false, refusals };
  const phases = plan.phases.map((phase) =>
    phase.retires && written.has(phase.id)
      ? {
          ...phase,
          // Word for word as the command has it, however the planner wrote it.
          retires: phase.retires.map((r) => ({
            ...r,
            ran: ends.get(`${phase.id} ${r.check}`) ?? r.ran,
          })),
        }
      : phase,
  );
  return { ok: true, plan: { ...plan, phases } };
}

/**
 * The design points no phase of `plan` cites that is not dropped. Not a refusal: the code may
 * do one already, or it may wait on a deferred decision. The planning gate
 * shows them, and the user decides whether the plan is missing something.
 */
export function uncitedDesign(
  objective: Pick<Objective, "design">,
  plan: Pick<PlanDraft, "phases">,
): DesignPoint[] {
  return objective.design.filter(
    (g) => !keptPhases(plan).some((p) => p.design.includes(g.id)),
  );
}

/** The refusals as the planner reads them back: one line each, by rule. */
export function describeRefusals(refusals: readonly PlanRefusal[]): string {
  return refusals.map((r) => `- [${r.rule}] ${r.message}`).join("\n");
}
/** The same for the user: why, a line each, without the rule's name, which is the planner's to go by. */
export function sayRefusals(refusals: readonly PlanRefusal[]): string {
  return refusals.map((r) => `- ${r.message}`).join("\n");
}
