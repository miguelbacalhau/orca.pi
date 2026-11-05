# Objectives: the default way to work with Orca

## Summary

An **objective** becomes the unit of work in orca.pi. `/orca new` creates one: a worktree, a
branch, and documents that track the work as it goes (outcome, decisions, phases, report). Research,
the discussion and the phase plan are done once per objective and shared by two executors:

- **`/orca loop`** builds the pending phases one after another, in the objective's worktree, one
  commit per phase on the objective's branch. You settle disputes and stalls.
- **`/orca run`** builds the pending phases in parallel by dependency, each phase in its own
  worktree, merged into an integration branch that fast-forwards the objective's branch when the
  run drains. Bounded rules settle disputes and stalls; what's left becomes a blocker.

`/orca run` stops being the create → run → deliver entry point. Creating is `/orca new`, delivering
is the objective's report, `/pr create` and `/orca archive`. The run controller keeps its
scheduler, wave planning, review/repair gates, verified publication and crash recovery, and loses
its interview, brief, spec stage and `/orca retry`.

This is orca.pi's own design. It does **not** share files or formats with the Claude Code plugin;
only `.orca/setup` and `.orca/secrets/` stay shared, as today.

## Decisions taken in discussion

| # | Decision |
|---|---|
| 1 | The objective is the container: worktree `orca-<slug>`, branch `feature/<slug>`, documents. Name: "objective". |
| 2 | Research, discussion and the phase plan (with plan review) are shared by both executors. The plan replaces the run's spec. |
| 3 | Loop works directly on `feature/<slug>`. Run integrates into its own branch and fast-forwards `feature/<slug>` on drain. |
| 4 | Phases carry dependency edges; file order is always a valid sequence. Shared interfaces live in the plan (`phases.md`). |
| 5 | `/orca run` with no arguments takes every pending phase that isn't blocked. |
| 6 | Ambiguity always resolves to the smaller scope that still meets every requirement. No doubt-rule setting. |
| 7 | `/orca loop` runs all pending phases in order; you can tell it to stop at any point. |
| 8 | `/orca open` loads an objective into the session. No ownership guard: one objective per session, by convention. |
| 9 | `/orca list`, the `o` view, status and archive become objective-centric. |
| 10 | Model config stays as it is: the same stage rows, reused by the new stages (see [Stages and config](#stages-and-config)). |
| 11 | No compatibility with the Claude plugin's objective files. |
| 12 | Checks are per repository, not per objective: the setup agent (today's doctor) derives, proves and installs `.orca/checks.json` beside `.orca/setup`. |

## Concepts

### Objective state, derived, never stored

Taking the first rule that holds:

| State | When |
|---|---|
| `archived` / `abandoned` | archived, landed or set aside |
| `active` | a phase is `active`: an executor is running it, or it was interrupted |
| `planning` | a proposed plan exists and no decision is open |
| `blocked` | a phase is `blocked` |
| `discussing` | a decision is open, or there is no plan yet |
| `ready` | a phase is `pending` |
| `landed` | every phase done and `feature/<slug>` is merged into the trunk |
| `idle` | every phase done |

### One executor at a time

An objective has at most one executor running: a loop or a run. While one runs, its phases are
`active` and `/orca loop`, `/orca run` and `/orca plan` are refused for that objective. This is
what makes run's fast-forward safe: nothing else commits to `feature/<slug>` meanwhile.

### Checks belong to the repository, derived by the setup agent

The controller, not an agent, runs the checks and gates on their exit codes:

- on the staged tree in every review round (`pipeline.ts:350`)
- on every publication candidate (`integrationChecks`, `pipeline.ts:100`)
- as part of each step's journal identity, so a resume never replays the wrong evidence

So it needs exact commands with stable ids. Today they are chosen per run in the launch dialog
(`RunOptions.checks`, `finalChecks`, `setup`, `cleanup`). They don't change from one objective to
the next, so they move to the repository, next to `.orca/setup`, and the same agent derives both
(see [Setup agent](#setup-agent)). Neither the discussion nor the run's approval asks about
checks. A phase still carries its own acceptance commands.

### Smaller scope, always

The `prefer-smaller-scope` text becomes a fixed line in the planner, implementer, repair and
reviewer prompts: *take the narrower reading that still meets every requirement; never drop a
requirement*. The reviewer treats that reading as not a defect. When the reading the implementer
chose changes behavior, it is recorded as a decided decision (`source: P3 (smaller scope)`) so it
shows in the digest and can be overturned in the discussion.

## Storage

Everything stays under `<root>/.orca/pi/`. Records are JSON validated with TypeBox, as runs are
today. The documents are Markdown rendered from the records on every write, for reading only.

```text
<root>/.orca/pi/objectives/<key>/          # key = <YYYYMMDD-HHMMSS>-<slug>
├── objective.json     # slug, title, base ref + commit, branch, worktree, outcome,
│                      #   requirements R*, non-goals, constraints C*, direction,
│                      #   archive record
├── decisions.json     # D-entries: question, state open|decided|deferred, source, options,
│                      #   decision, why
├── plan.json          # the installed plan: interfaces, final acceptance, phases
├── plan/
│   ├── proposed-<n>.json   # a planning pass's proposal until approved
│   └── review-<n>.json     # its review findings
├── journal.jsonl      # objective events: created, decided, plan installed, phase states,
│                      #   executor started/stopped, fast-forwarded, archived
├── report.json        # per phase: executor, commit, rounds, declines, unresolved findings,
│                      #   checks, usage; blocked; follow-ups; deliverable state
├── objective.md  decisions.md  phases.md  report.md     # rendered documents
└── loop/P<n>/         # loop's per-phase checkpoints (see Loop)
```

Runs keep `<root>/.orca/pi/runs/<key>/` and their manifest, journal and lock. A run's manifest
gains `objective: <key>` and its frozen inputs (below).

### A phase

The run's `itemSchema` becomes the phase, with a state:

```ts
{
  id: "P3",                 // never reused, continues past the highest ever given
  title, goal,
  dependencies: ["P1"],     // must appear earlier in the file order
  files: [...],             // expected ownership, the run's conflict signal
  requirements: ["R2"],     // objective requirements it realizes
  decisions: ["D1", "D4"],  // decisions it realizes
  acceptance: [commands],   // the phase's own; every `phase` check in checks.json gates it too
  state: "pending" | "active" | "done" | "blocked",
  source: "plan" | "loop",
  commit?: sha,             // done
  blockedOn?: "D7",         // blocked
  executor?: { kind: "loop" } | { kind: "run", run: <key> },
}
```

`plan.json` also holds what the spec held and agents rely on: `interfaces`, `assumptions`,
`risks`, constraints and direction restated for the codebase with citations (`C*`, `D*`),
and `finalAcceptance`.

## Commands

| Verb | Does |
|---|---|
| `/orca new <idea>` | creates the objective, worktree and branch; research; discussion; ends in the planning gate |
| `/orca open [slug]` | picker of objectives (or the named one); loads it into this session and prints the digest |
| `/orca plan` | runs the planning gate: planner → plan review → one revision → approval |
| `/orca loop [--until P<n>] [instructions]` | runs pending phases in order; with instructions, first adds one ad-hoc phase |
| `/orca run [P<n>…]` | runs every non-blocked pending phase (or the named ones) in parallel |
| `/orca stop` | stops the running executor, now or after the current phase |
| `/orca status` | the loaded objective's state, phases and open decisions, no model turn |
| `/orca archive` | lands or sets aside the loaded objective; `--undo` restores |
| `/orca init`, `doctor`, `config` | unchanged |

Removed: `/orca list` (folded into `open`), `/orca retry`, `/orca cancel` (becomes `stop`).
`:orca` keeps aliasing `/orca` and its verb table follows the new verbs.

### Session loading

- A session has at most one loaded objective: a pointer, like today's run selection
  (`selection.ts`), cleared on session replacement.
- `session_start` auto-loads the objective whose worktree is the session's cwd, so
  `/worktree switch orca-<slug>` lands you in the objective with its context already loaded.
- No ownership claim or lease on the objective. The **executor** keeps the run controller's lock
  and heartbeat, because that is crash recovery, not a session guard.

## `/orca new` and the discussion

1. **Create.** Slug from the idea. Branch `feature/<slug>` from the base (the default worktree's
   branch, unless the user names one) and worktree `orca-<slug>`, provisioned (secrets, then
   `.orca/setup`). Refuses an existing branch or worktree. Writes `objective.json`, loads it.
2. **Research**, in parallel with provisioning: the existing `orca_research` in an isolated
   snapshot of the base commit. A provisioning warning is mentioned once.
3. **Discussion** in the main conversation, a few questions per round, grounded in research.
   It writes as it goes, never one document at the end: outcome, requirements `R*`, non-goals,
   constraints `C*`, direction, and one decision per question raised (`open`) or settled
   (`decided`). No work items, interfaces or file ownership during the discussion.
4. **Hand-off.** When the user says go and no decision is open, the planning gate runs. A user who
   stops leaves it `discussing`; `/orca open` resumes there.

`conversation.md` is rewritten for objectives: tools, routing by state, smaller-scope rule.

### Conversation tools

Replacing `orca_save_preparation`, `orca_launch` and `orca_resolve`:

| Tool | For |
|---|---|
| `orca_objective` | read the digest or one section; write outcome, requirements, non-goals, constraints, direction |
| `orca_decide` | add or update a decision |
| `orca_plan` | start the planning gate |
| `orca_loop` | start the loop (optional `until`, optional ad-hoc phase) |
| `orca_run` | start a run over phases; `status` action stays |
| `orca_stop` | stop now or after the current phase |
| `orca_research`, `orca_investigate`, `orca_context` | kept, retargeted to the loaded objective |

## Planning gate

The spec stage and its review, moved up to the objective and made repeatable.

1. **Plan.** The planner (today's spec agent, `src/agents/spec.ts`, rewritten) explores the
   objective worktree's HEAD read-only and writes the whole next plan: phases with dependencies,
   files, requirement/decision references and acceptance commands, plus
   interfaces, constraints/direction with citations, and final acceptance. It sizes phases so that
   each is one reviewable commit, and prefers independent phases where the work allows it.
2. **Validate.** Today's `validateSpec` rules plus replanning rules, each a typed refusal that goes
   back to the planner once:
   - every requirement and constraint is cited
   - done phases are copied unchanged
   - a blocked phase whose decision is still open stays as it is; one whose decision is decided is
     rewritten as pending under its id
   - pending phases may be rewritten, reordered or dropped
   - an attempted phase cannot be dropped while its work may remain in the worktree
   - new ids continue the sequence
   - dependencies point only at earlier phases
   - no decision is open
3. **Review.** Today's spec review (the `reconcile` stage) against the objective, its decisions
   and the code. Critical/High findings get exactly one revision, which is final.
4. **Approve.** The approval dialog (`approval.ts`) shows the rendered `phases.md` (phases,
   dependencies, interfaces) and the remaining findings. Approve → installed as
   `plan.json`. Decline → back to the discussion; the proposal stays and the objective lists as
   `planning`.

Approval is never automatic: every installed plan has been seen by you.

## Loop executor

Runs pending phases in file order inside the objective worktree, on `feature/<slug>`, until none
is left, `--until P<n>` is reached, a phase blocks, or you stop it.

Per phase it reuses the run's per-item pipeline (`pipeline.ts`: plan → implement → acceptance and
project checks → independent review → repair → `reviewAndCommit` of the exact reviewed tree), with
three differences:

- **Where:** the objective worktree itself. No item worktree, no item branch, no publication
  queue: the commit lands directly on `feature/<slug>`.
- **Who settles the stop points:** wherever the run would stop the item (repair rounds exhausted,
  an unchanged tree with a repeated blocking finding, a check failing again, a fix that belongs in
  the plan), loop puts it to you in pick mode:
  - continue: one more repair round
  - decline the finding, with a reason the next review weighs
  - commit anyway: the deliverable becomes `unverified`, naming the phase
  - block: an open decision is written and the phase becomes `blocked`; the loop stops
  Every ruling is recorded as a decided decision with its source (`P3 round 2 (dispute)`).
- **No questions about ambiguity:** the smaller-scope rule settles those.

Checkpoints go under `loop/P<n>/` through the same journal/checkpoint machinery the controller
uses, so an interrupted phase resumes from its last completed step. A phase interrupted with a
dirty tree resumes by revalidating: checks and review over the tree as it is.

### Stopping

- `/orca stop` (or telling the agent in chat, which calls `orca_stop`) asks: **now** or **after
  this phase**.
- **Now** stops at the next checkpoint. The phase stays `active` and the next `/orca loop`
  resumes it.
- **After this phase** lets the current phase commit, then stops.
- `--until P<n>` (or "stop after P4" in chat) runs up to and including that phase.

## Run executor

Same controller, scheduler and gates. What changes:

- **Inputs.** `/orca run` freezes a snapshot into the manifest: the objective's outcome,
  requirements, constraints, direction, the decisions the chosen phases cite, the plan's
  interfaces and final acceptance, the chosen phases, and `.orca/checks.json` as it reads at
  launch (with its digest), so a mid-run edit of the file never changes a running run's gates. This replaces brief + spec. The spec
  stage and spec review are skipped: the planning gate already did them.
- **Scope.** No arguments → every pending, non-blocked phase. Named phases → those, refused if a
  dependency is neither done nor included. Phases are scheduled in the existing readiness waves:
  a wave is planned (item planner, in its worktree) once its dependencies are in the integration
  branch, and reconciled when it holds two or more phases.
- **Branches.**
  - integration branch `feature/<slug>-R<n>`, cut from `feature/<slug>`'s tip; the run publishes
    into it, which keeps the "unoccupied target" rule unchanged
  - phase worktrees `orca-<slug>-P<n>` on `feature/<slug>-P<n>`
  - the objective worktree is idle during the run and must be clean when the run starts
- **Drain.**
  - final acceptance runs on the integration tip in a detached candidate, as today
  - then `feature/<slug>` is fast-forwarded from inside the objective worktree
    (`merge --ff-only`) and provisioning runs again
  - delivered phases → `done` with their merge commit; undelivered → back to `pending`; stopped
    by a blocker → `blocked` on a new open decision
  - partial success lands whatever was delivered
  - a failed final acceptance makes the deliverable `unverified`; it is never discarded
  - phase worktrees, item branches and the integration branch are removed after the fast-forward
- **Blockers.**
  - what used to wait on `/orca retry` (a phase's planner failing twice, an unresolvable item)
    becomes a blocked phase with an open decision; independent work finishes first
  - the decision is discussed after `/orca open`, then `/orca plan`, then loop or run again
  - `resolution.ts` and `orca_resolve` go away; `investigation.ts` stays for the discussion
- **Stop.** `/orca stop` now = today's cancel (stop at the next checkpoint, then drain). After
  this phase = stop scheduling new phases and let the ones in flight finish. Both drain to the
  fast-forward.
- **Approval.** No launch dialog for briefs. One Yes/No naming the phases, concurrency and
  models from `/orca config`.

The prompts that today read the spec (`prompts.ts`) read the frozen snapshot through the same
shape: the spec type is kept, built from objective + plan, so planners, implementers, reviewers
and repair change little.

## Stages and config

No new rows; `/orca config` stays as it is.

| Row | Used by |
|---|---|
| `research` | objective research |
| `spec` | the objective planner |
| `reconcile` | plan review; run's wave reconciliation |
| `plan` | a phase's planner (loop and run) |
| `implement`, `review`, `repair` | both executors |
| `verify` | run's final acceptance; loop's final acceptance once the last phase is done |
| `doctor` | the setup agent: provisioning script and checks |

The loop uses the repository's checks and the config's limits (`repairRounds`, `agentAttempts`) as
defaults; loop's rulings let you go past `repairRounds`.

## Report and delivery

- `report.json` → `report.md`, written by phase completion, blocking, and the run's drain:
  - **Deliverable** `feature/<slug>`, and its state: `verified`, or `unverified — P3 (<sha>)
    <why>`. It only goes down.
  - **Phases:** per phase, the executor (loop or run R<n>), the commit, decisions, review rounds,
    repairs, declines, unresolved findings, checks and usage.
  - **Blocked:** `None`, or the phase and the decision it waits on.
  - **Follow-ups** `F<n>`: unresolved Medium/Low findings and out-of-scope findings. A decision
    citing `F<n>` takes it.
- `/pr create` (`pull-request.ts`) finds the objective by branch and drafts from `report.md`,
  the outcome and the decided decisions. It refuses an objective with pending, active or blocked
  phases.
- `/orca archive`:
  - **landed:** removes the worktree and branch
  - **not landed:** confirms what is set aside, commits a dirty tree as one `wip:` commit, keeps
    the tip at `refs/orca/archive/<slug>`, removes worktree and branch
  - **`--undo`:** recreates the branch; the next `/orca open` re-adds the worktree

## Surfaces

- **`o` view:**
  - without a loaded objective: the objective list, grouped by state, archived ones counted
  - with one: header (title, state, branch, spend), phase rows (`✓ done <sha>`,
    `● implement · review r2 · run R1`, `◌ pending`, `✕ blocked on D7`), open decisions, and the
    agents pane for the running executor; `enter` on a phase switches to its worktree, as items
    do today
- **Footer indicator:** `⠋ orca P3/6 review` (loop), `⠋ orca run 2/4` (run),
  `! orca needs input`, `■ orca stopping`.
- **Chat lines:** the `ORCA` chip for phase done, blocked, fast-forwarded, and the
  plan installed.
- **`/orca status`:** the digest without a model turn.

## Setup agent

Today's doctor (`src/agents/doctor.ts`, `src/workflows/orca/doctor.ts`) becomes the repository's
setup agent and derives two artifacts in one pass, because a check can only be proven in a
worktree setup has provisioned, and both come from the same sources (package scripts,
lockfiles, CI, README).

- **`.orca/setup`:** unchanged: provisioning, proven, approved, stamped, drift-checked.
- **`.orca/checks.json`:** new, beside it, machine-local, never committed:

  ```json
  {
    "provenance": { "derivedAt": "…", "sources": { "package.json": "<sha256>", ".github/workflows/ci.yml": "<sha256>" } },
    "checks": [
      { "id": "typecheck", "run": "bun run typecheck", "timeout": 300, "gate": "phase" },
      { "id": "lint",      "run": "bun run lint",      "timeout": 120, "gate": "phase" },
      { "id": "test",      "run": "bun run test",      "timeout": 600, "gate": "phase" },
      { "id": "e2e",       "run": "bun run e2e",       "timeout": 1800, "gate": "final" }
    ]
  }
  ```

  - `gate: "phase"` checks gate every phase (each review round, every publication).
  - `gate: "final"` checks run only in final acceptance; they replace `finalChecks`.
  - Fine-grained ids beat one aggregate `ci`: a failing check names itself in the evidence the
    repair agent gets.

  A config rather than a script: the controller needs ids, timeouts and per-check evidence, and
  a list validates against a schema. Logic belongs in the repo's own scripts, which checks call.

**How a check is proven.** In the throwaway worktree at the trunk tip, after setup has run:

- it exits 0 on the trunk; a check red on the trunk would block every phase, so it is left out
  and the report names it
- it finishes within its timeout
- it leaves `git status` clean and tracked files byte-identical; this replaces the old per-run
  `setup`/`cleanup` check commands, and a check that writes outside ignored paths is rejected
- it runs non-interactively, stdin closed

Like setup, it gets at most two repair rounds, a diff against the installed file, and is written
only on your approval. Approval covers both files in one dialog, each approvable on its own.

**Drift and absence.**

- A drifted `checks.json` (its sources changed) warns and points at `/orca doctor`, like setup.
- A missing one: `/orca new` and the discussion work without it. `/orca loop` and `/orca run`
  refuse and point at `/orca doctor`, since there is nothing to gate on.
- `/orca init` runs the doctor's deep pass, so a repository set up through it has both files.

## Legacy runs

Runs under `.orca/pi/runs/` from before the cut stay listed in the `o` view under "Legacy runs":
readable, archivable, never resumed. Drain or finish in-flight runs before upgrading. The
recorded schemas keep `doubtRule`, `checkpoint`, brief and spec as optional so old records still
read.

## Milestones

Each one lands green on `bun run ci` with tests mirrored under `tests/workflows/orca/`.

0. **Setup agent checks.** `checks.json` schema, provenance and drift; the doctor prompt and
   `deriveSetup` extended to derive and prove checks; one approval for both files; the
   readiness line names both. The current launch dialog prefills its checks from the file, so
   this ships on its own, before objectives exist.
1. **Objective store.** Schemas, records, journal, derived state, document rendering, phase-id
   sequencing, plan validation rules (from `validateSpec` plus the replanning rules). Pure, so
   most of it is unit-tested with fixtures.
2. **`/orca new` + `/orca open` + discussion.**
   - worktree/branch creation and provisioning
   - research retargeted
   - conversation tools and the rewritten `conversation.md`
   - session pointer and auto-load on `session_start`
   - `/orca status`
3. **Planning gate.** Planner prompt rewrite, validation loop, plan review, approval, install,
   `/orca plan`.
4. **Loop executor.**
   - per-phase pipeline in the objective worktree; the rulings in pick mode
   - checkpoints and resume, `/orca stop`, `--until`, the ad-hoc phase
   - report entries
5. **Run executor retarget.**
   - frozen snapshot instead of brief+spec; spec stage removed from the controller
   - phase scope, integration branch, drain + fast-forward, blockers → decisions
   - the stop variants
6. **Delivery.** Report rendering, follow-ups, `/pr create` from the objective, archive and undo.
7. **Surfaces.** The `o` view, footer indicator, chat lines, `:orca` verb table.
8. **Removal and docs.**
   - delete preparations, briefs, launch, `orca_save_preparation`, `orca_launch`, `orca_resolve`,
     `resolution.ts`, `/orca list`, `/orca retry`, `/orca cancel`, doubt rule and checkpoint
   - legacy run listing
   - README's Orca section and AGENTS.md

Milestones 1–4 give a usable loop-only Orca. Milestone 5 brings parallelism back and 8 removes
the old entry point, so the old `/orca new` keeps working until then.

## Open questions

1. **Does loop plan each phase?** The plan above reuses the item planner before implementing, as
   run does. Skipping it makes loop cheaper and leaves the implementer to plan. My lean: keep it,
   so both executors produce the same evidence.
2. **Ad-hoc phases.** With `/orca loop <instructions>`, the session writes the phase (title,
   goal, 1–3 acceptance commands) and runs it without the planner or plan review. Should it at
   least go through `plan.json` validation and show you the phase before running? My lean: validate
   yes, confirm no.
3. **Loop's final acceptance.** Run verifies the integrated whole at the end. Should loop run
   `verify` when the last pending phase is done, or only on `/pr create`? My lean: when the last
   phase is done.
