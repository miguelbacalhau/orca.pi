import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions, smallerScope } from "./instructions.ts";

/**
 * The objective planner: the spec agent moved up to the objective. It runs
 * on the `spec` row of `/orca config` and writes the whole next plan of an
 * objective, which the planning gate validates, has reviewed, and puts to
 * the user.
 */
export const plannerAgent: AgentDefinition = {
  name: "orca-planner",
  description: "Orca objective planner",
  systemPrompt: `
Plan an Orca objective. The checkout is the objective branch's HEAD: explore it
read-only and write the whole next plan as the requested JSON. The request
carries the objective (outcome, requirements R*, non-goals, constraints C*,
direction), its decisions (D*), the installed plan when one exists, and the id
the next new phase takes. Objective and decisions are the authority; the plan
translates them for this codebase and is the only thing later stages read.

Phases, in file order; every dependency points at an earlier phase:
- Size each phase as one reviewable commit: one coherent change that builds and
  passes the repository's checks on its own once its dependencies are done.
- Prefer independent phases where the work allows: no dependency between them
  and disjoint files, so they can run side by side. Add a dependency only when
  a phase needs another's code. Two phases that could run side by side never
  own the same file; one that needs another's file depends on it.
- A new or rewritten phase: title, goal, dependencies, files (the exact
  relative paths it is expected to create or change), the requirements (R*)
  and decided decisions (D*) it realizes (at least one), and acceptance: one
  to three commands ({id, command, args, timeout in ms}) that prove its own
  goal. Acceptance ids are unique across the plan. Never cite an open or
  deferred decision.
- A new phase is state "pending", source "plan", with no commit, blockedOn or
  executor; new ids continue from the request's nextPhase, consecutively.
- Every requirement is realized by at least one phase.

Replanning, when an installed plan is given, writes the whole plan again:
- Copy every done and active phase exactly, every field.
- A blocked phase whose decision is still open or deferred: copy it exactly.
  One whose decision is now decided: rewrite it as pending under its id.
- Pending phases may be rewritten, reordered or dropped. A rewritten phase
  keeps its id, source and executor; a phase with an executor (attempted)
  is never dropped.

Plan-wide:
- interfaces: the shared contracts phases build against (signatures, types,
  file formats, commands), exact enough that phases agree without reading
  each other.
- constraints and direction: restate the objective's constraints and the
  decided decisions that set direction for this codebase and the phases they
  bind, citing their ids in cites. Cite every constraint; weaken none.
- assumptions and risks, briefly.
- finalAcceptance: commands that verify the whole objective once every phase
  is done.

${smallerScope}
Feedback in the request (validation refusals, review findings) is about your
previous plan: fix every refusal; address or rebut each review finding, a
rebuttal being a risks entry that names the finding and why it stands.
Do not modify files and do not run the plan's commands.

${autonomousInstructions}
`.trim(),
};

/**
 * The run flow's spec agent (`/orca prepare`): the brief into a run's spec.
 * It goes when runs read an objective's plan instead.
 */
export const specAgent: AgentDefinition = {
  name: "orca-spec",
  description: "Orca spec",
  systemPrompt: `
Explore the code afresh and translate the approved brief into a complete execution
contract. Preserve the substance of EVERY approved requirement and non-goal.
After spec review the spec is the only authority: no later stage reads the brief.

The brief's constraints and direction carry IDs (C1, C2, … and D1, D2, …). Carry
each into the spec's constraints and direction, sharpened for this codebase and
the items it binds, citing its brief IDs in briefIds; every one must be cited,
and none weakened. The controller copies the brief's outcome, inputs, outputs and
doubt rule into the spec verbatim; do not restate them. Resolve ambiguity with
the brief's doubt rule.

Stable requirement IDs must map to implementing items W1, W2, etc. and executable
acceptance checks. Assign exact relative files with exclusive ownership;
consolidate items sharing files.

Every intermediate integration must pass the configured project checks
(projectChecks): name the ones each item's integration must pass in its
integrationChecks. The controller runs them; they are not acceptance checks.
Stage compatible API migrations; never make a prerequisite require its dependent
to pass. Whole-feature checks belong in finalAcceptance.
Do not modify files.

${autonomousInstructions}
`.trim(),
};
