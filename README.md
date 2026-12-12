<p align="center">
  <img src=".github/logo.png" width="280" alt="orca.pi logo">
</p>

<h1 align="center">orca.pi</h1>

<p align="center">
  Vim-style modes, git worktrees, live subagents, and an autonomous feature workflow for the
  <a href="https://github.com/earendil-works/pi">Pi Coding Agent</a>.
</p>

orca.pi is a Pi package that turns Pi into a worktree-first workbench. It replaces Pi's editor
with a modal one. Worktrees and GitHub pull requests become commands and full-screen views. A
screen shows every subagent's transcript as it streams. And it brings **Orca**, a workflow that
takes a feature from a one-line idea to a reviewed, committed branch. Orca discusses the idea
with you and plans it as phases. It then builds each phase in a worktree of its own, reviews it
independently, and repairs it until it is clean.

```text
/worktree init [<url> [<path>]]   # adopt the bare-repo layout (once per repository)
/orca init                        # set the repository up: provisioning script and checks
/obj new <idea>                   # research the idea, then discuss it with you
/obj plan                         # propose a reviewed phase plan for you to approve
/obj loop [--until P<n>]          # build pending phases one by one, one commit each
/obj run [P<n>…]                  # build pending phases in parallel, each in its own worktree
/obj status | stop | archive      # inspect, stop, or retire the loaded objective
/pr create                        # open a pull request drafted from the objective's report
```

From normal mode, `g` opens the git view, `a` the live agents, and `o` the objectives.

It is the Pi counterpart of [orca](https://github.com/miguelbacalhau/orca), the Claude Code
plugin, and shares a repository's provisioning script and secrets with it.

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [What you get](#what-you-get)
- [Orca](#orca)
- [Theme](#theme)
- [Development](#development)

## Requirements

| | |
|---|---|
| **Pi** | Built and tested against Pi 1.0.3 (Node 22.19 or later, as Pi requires). |
| **git** | With worktree support. Worktree commands and Orca expect the bare-repo layout that `/worktree init` sets up. |
| **gh** | Optional. Authenticated, with a GitHub `origin`, it enables `/pr` and the pull-request lists. Without it those features stay silent. |
| **Models** | Access to the models Orca's stages use; `/orca config` picks them per stage. |

## Install

```sh
pi install git:github.com/miguelbacalhau/orca.pi@v0.1.0
```

To try it for one session without installing, run
`pi -e git:github.com/miguelbacalhau/orca.pi@v0.1.0`. There is no build step: Pi loads the
TypeScript directly.

## Quick start

1. **Pick the theme** (optional). Choose `onedark` in `/settings`. Each mode has its own color
   under any dark theme (see [Theme](#theme)).
2. **Adopt the bare layout.** In a repository, run `/worktree init` to convert it in place, or
   run `/worktree init <url> [<path>]` to clone a repository straight into the layout. Every
   mutating step asks you first.
3. **Set the repository up.** `/orca init` checks the layout and offers the doctor. The doctor
   derives a worktree provisioning script and the repository's checks, proves them in a
   throwaway worktree, and asks for your approval.
4. **Start an objective.** `/obj new add rate limiting to the public API` creates the branch,
   the worktree, and the records, researches the code, and starts the discussion.
5. **Plan.** Answer the questions, then say go (or run `/obj plan`). Approve the reviewed plan
   in the dialog.
6. **Build.** `/obj loop` builds phase after phase in the objective worktree. `/obj run` builds
   independent phases in parallel. Press `o` to watch.
7. **Deliver.** From the objective's worktree, `/pr create` opens a pull request drafted from
   its report. Merge it yourself, then `/obj archive`.

## What you get

### A modal editor

The extension takes over Pi's editor with four modes:

- **normal**
- **insert**, which refuses `/` and `!` lines.
- **cmd** (`:`), where commands run: Pi's `/` commands as well as the `:` commands the extension
  registers. A completion menu sits above the input.
- **shell** (`!`, labelled SH), which runs Pi's `!` bash lines and completes `@` file
  references.

From normal mode, `g` opens the git view, `a` the live agents, and `o` the objective view (the
obj mode).

When a command asks for a decision, the input switches to pick mode (labelled PICK). The input
holds the question and the choices; `enter` picks and `esc` cancels. Afterwards, the mode you
were in comes back. A plain question is Yes/No. When Orca asks about a document (a proposed
plan, the doctor's report), it first shows the document in the chat, then asks
Approve/Decline. What came of it is the one line that follows. A decline that changes nothing
leaves one dim `Declined: <title>` line.

### Worktrees as a first-class citizen

The extension expects a bare-repo layout: `.bare/` holds the repository and every worktree sits
beside it.

- `/worktree init` gives a conventional repository that layout in place. It moves `.git` to
  `.bare`, checks the branch out as a sibling worktree, and offers to delete the old files.
  `/worktree init <url> [<path>]` clones a URL into the layout instead. Every mutating step
  confirms first.
- `/worktree` picks a worktree to switch to. `switch`, `default`, `add`, `remove`, and `merge`
  do what they say. `:wt` is the modal alias.
- `/commit` commits everything pending. When no message is given, a subagent drafts it.
- `pi --worktree <name>` starts in a worktree.

Outside the layout, every verb, and `/orca` and `/obj`, point at `/worktree init`.

### Pull requests through `gh`

`/pr show`, `comments`, `checks`, `web`, `refresh`, `create`, and `ready` act on the active
worktree's pull request; `:pr` is the alias. Only `/pr create` opens one, drafting its title and
body with a subagent. Everything degrades to silence when `gh`, auth, or a GitHub `origin` is
missing.

### A git view on `g`

A screen in place of the chat. Worktrees are on the left. The active worktree's status, and as
much of its log as fits, are on the right. The mode box and the input stay at the bottom. With
GitHub reachable, a Pull requests box under the worktrees lists every open pull request: its
number, check verdict, review decision, and branch. The number is a link, so clicking it opens
the pull request.

| Key | Action |
|---|---|
| `w` | Focus the worktree list |
| `j` / `k` | Move |
| `tab` | Move between the worktree and pull request lists |
| `enter` | Switch to the worktree, or open the pull request in the browser |
| `d` / `x` / `m` | Set default, remove, merge the selection into the active worktree |
| `a` / `c` / `r` | Add a worktree, commit, refresh |
| `o` | Open the selected pull request in the browser |
| `v` | Open the pull request's review: its unresolved threads fill the screen |
| `A` / `p` | In a review: include resolved and bot threads, refetch |
| `esc` | Pop the review, then clear focus, then leave |

### Live agents on `a`

The screen fills with the live transcripts of every subagent this session is running, Orca's
stage agents included. They sit side by side and are drawn like the chat: markdown replies,
tool calls with their results, and tokens as they stream. A roster on the left lists them.

| Key | Action |
|---|---|
| `j` / `k` | Move the roster cursor |
| `space` | Hide or show an agent |
| `tab` | Cycle pane focus |
| `enter` | Zoom a pane |
| `ctrl-u` / `ctrl-d`, `G` | Scroll a pane, follow again |
| `ctrl-o` | Expand tool output and prompts |
| `t` | Show thinking |
| `r` | Toggle the roster |
| `x` | Dismiss a finished agent |

A finished agent leaves the screen unless it has focus. A failed one stays, marked `✕`, until
dismissed. A pane's title ends with the agent's spend, `↑12.3k ↓4.5k $0.12`: fresh input (cache
reads and writes left out), output, and the cost once it is known. Each spawn also leaves
`<id>.txt` and `<id>.json` under `.pi/subagents/`.

### A status footer

From left to right the footer shows:

- the directory and the branch (in git's color)
- the session name and the extension statuses
- the session's token totals as Pi shows them (`↑` input, `↓` output, `R`/`W` cache reads and
  writes, as in `950`, `38.2k`, `1.2M`) and its cost
- the context window's share in use, the model, and the thinking level

The share turns yellow above 70% and red above 90%, as in Pi's own footer. On a narrow terminal
the session name gives way first, then the cost, then the token totals. The share stays with
the model.

While this session executes an Orca loop or run, the footer also shows a short indicator in its
status color: `⠋ orca P3/6 review`, `⠋ orca run 2/4`, `! orca needs input`, or
`■ orca stopping`.

### Chat lines that say who spoke

What a mode leaves in the chat starts with a solid chip in that mode's color:

- `OBJECTIVE` on an objective's context lines and its tool calls, a plan put to you or
  installed, a phase done or blocked, a run's end, and an archive.
- `ORCA` on the repository's setup: the doctor's report and what came of it, and a lock taken
  over.
- `GIT` on a worktree added, removed, or merged, a commit, and a pull request opened or marked
  ready.
- `AGENTS` when a subagent of this session fails and no workflow owns it, unless its spawner
  reports the failure itself. `/commit` and `/pr create` report a failed drafter once, in their
  own error, with where its transcript is.

A `✓`, `!`, or `✕` after the chip gives the outcome. These lines are session entries, so they
come back on `/resume` and never reach the model. Progress lines and replies to a query stay
Pi's own transient lines.

## Orca

Orca takes a feature from a one-line idea to a reviewed, integrated branch. Its unit of work
is the **objective**:

- a branch `feature/<slug>`
- a worktree `orca-<slug>` beside yours
- records that track the work as it goes: outcome, decisions, phases, report

Research, the discussion and the phase plan happen once per objective. Two executors then build
the plan, every child agent in a worktree of its own.

Two commands split the work: **`/orca` is about the repository, `/obj` is about an objective.**

- `/orca` sets a repository up, checks it and configures it: `init`, `doctor`, `config`.
- `/obj` creates, opens, plans, builds, inspects and archives objectives: `new`, `open`, `plan`,
  `loop`, `run`, `stop`, `status`, `archive`.

No verb belongs to both, and a verb given to the wrong one gets the usual unknown-verb line.
`:orca` and `:obj` are the modal aliases.

- A bare `/orca` prints its verbs.
- A bare `/obj` prints the loaded objective's status. When no objective is loaded it opens the
  picker; outside the TUI it prints the verbs. `/obj help` prints the verbs.
- A mistyped verb gets a one-line list of the verbs. Wrong arguments get only that verb's
  usage, as with `/worktree` and `/pr`.

### Objective verbs

- `/obj new [--base <ref>] <idea>` creates an objective: the branch `feature/<slug>` from the
  base (the default worktree's branch unless you name one), the worktree `orca-<slug>`
  provisioned in the background, and its records. It refuses a branch or worktree that already
  exists.
  - Research runs once, in an isolated snapshot of the base.
  - The discussion follows in the main conversation, a few questions per round. It writes as it
    goes: the outcome, requirements `R*`, non-goals, constraints `C*`, direction, and one
    decision `D*` per question, either raised (`open`) or settled (`decided`). No phases,
    interfaces or file ownership are written during the discussion.
  - When you say go and no decision is open, it plans (below).
- `/obj open [<slug>]` loads an objective into this session and prints its digest. Without a
  slug it opens a picker.
  - Starting Pi in `orca-<slug>`, or switching into it, loads the objective by itself.
  - One objective is loaded per session. Loading sets a pointer, not a claim, and `/new`,
    `/resume`, `/fork`, `/reload`, or a switch elsewhere clears it.
  - Loading never authorizes planning or execution.
  - Given a legacy run's id, it opens that run read-only (see [Legacy runs](#legacy-runs)).
- `/obj plan`, or saying go in the discussion, runs the planning gate.
  - The planner explores a read-only snapshot of the objective branch and writes the whole
    plan. Each phase is sized as one reviewable commit and is independent where possible.
  - Each phase lists its dependencies, which always point at earlier phases, so file order is a
    valid sequence. It also lists its files, the requirements and decisions it realizes, and
    its acceptance commands.
  - The plan also restates the shared interfaces, constraints and direction for the code, with
    citations, and gives the final acceptance.
  - A plan that fails validation goes back to the planner once.
  - The plan review checks the plan against the objective, its decisions and the code. Critical
    or high findings get one revision, which is final.
  - You then approve the rendered plan, with the review's findings, in a dialog. Approving
    installs it (`plan.json`, rendered as `phases.md`). Declining keeps the proposal, and the
    objective lists as `planning` until you plan again. Approval is never automatic.
  - Replanning copies done and active phases unchanged. It rewrites a blocked phase as pending
    once its decision is decided, and never drops a phase whose work may remain.
  - It refuses while a decision is open, a phase is active, or an executor holds the objective.
- `/obj loop [--until P<n>] [<instructions>]` builds the pending phases one after another in
  file order, inside the objective worktree. Each phase is one commit directly on
  `feature/<slug>`.
  - A phase has no round cap: it is repaired and reviewed again until a review no longer
    blocks. The stall rule is the brake. From the second review on, one that still blocks is
    yours to rule on when
    - a blocking finding an earlier repair was handed is back (findings match by their ID,
      which the reviewer keeps for a finding that persists),
    - it blocks on more findings than the review before, or
    - it is the fifth review or a later one.

    Otherwise the phase moves on to the next repair unasked: new blocking findings, no more
    than before, are progress. Continuing is one round at a time.
  - Checks still red after a repair that already had failing checks to fix are yours to rule
    on too, whether or not the tree changed.
  - Medium and low findings ride along with the blocking ones. A review that no longer blocks
    and leaves some open earns one minor pass: a repair fixes or declines them, and no review
    follows it. The controller runs the checks on the result and commits it, so those edits
    go unreviewed; the report lists the findings. Checks the pass broke are repaired the same
    way, and a commit a hook refuses is reviewed again.
  - Where a phase stops, you rule in a pick. The choices:
    - one more repair round
    - decline the finding with a reason, which settles it: it never gates again, no repair is
      handed it, and the reviews that follow are told it is closed
    - accept a failing check as known red at the base, for the whole objective. It is offered
      when the repair reports that the check fails the same way without the phase's change. The
      check goes into the objective's baseline (`B1`, `B2`, …) with what in it is red and your
      reason, no later phase is asked about it, and the deliverable stays verified.
    - carry on with the failing checks red, for this phase only. The deliverable is unverified
      until a final acceptance passes.
    - commit anyway, which makes the deliverable unverified for good. It is not offered where
      only a check fails again: carrying on commits the same reviewed tree.
    - block: an open decision is written, the phase is `blocked`, and the loop stops
  - A blocked phase stops the whole loop. While one is blocked, `/obj loop` starts no phase,
    not even one independent of it, and adds no ad-hoc phase: it refuses, naming the phase and
    the decision it waits on. Decide it in the discussion, then `/obj plan` rewrites the phase
    as pending. Only a phase the loop left `active` still resumes.
  - An accepted check stops gating at once: the round commits its reviewed tree when nothing
    else blocks it. The review is told what was accepted and raises anything else the check's
    output shows as a finding; a repair is told to leave it red.
  - A repair may decline a medium or low finding, and that decline stands: no later review of
    the phase raises it again. Its decline of a critical or high finding is a dispute, and
    yours to rule on right after that repair, before the next review:
    - decline it, which settles it as above; left without a reason of your own, the decline
      carries the repair's
    - fix it, with your reason: a repair gets the finding again at once with that reason, a
      review follows, and no repair's decline of that finding counts again
    - block
  - Every repair is told which findings you settled, so it does not undo one, and which you
    sent back.
  - Every ruling is recorded as a decision with its source (`P3 round 2 (stall)`).
  - An implementer or a repair cannot ask you anything directly, so its answer carries a
    status:
    - `needs_input`, with questions only you can answer, such as two readings of the phase
      that ship different behavior. Each is put to you in a pick: answer it in a line, or
      decide later, which writes it as an open decision, blocks the phase on it, and stops the
      loop. Once all are answered, the same stage runs again with your answers, over the work
      tree as it was left. Each answer is a decided decision (`P3 (implementer question)`,
      `P3 (repair question)`): the reviews and repairs that follow in the phase are told it,
      and later phases are built under it.
    - `infeasible`: the phase cannot be built as planned. You are not asked: an open decision
      is written that says why (`P3 (infeasible)`), the phase is `blocked` on it, and the loop
      stops. Nothing unbuilt is reviewed.
  - A commit that does not stand goes back into the rounds; the loop never bypasses a hook.
    - A commit hook that fails reaches a repair as a failed check with its output, and a fresh
      review follows before the next commit.
    - A hook that rewrote files and let the commit through gets that commit undone with every
      change kept. The rewritten tree is checked and reviewed as it stands, so a hook that only
      reformats converges on the next commit.
    - A second refused commit is yours to rule on: continue or block, never commit anyway.
  - A phase that changed nothing never passes review and is never committed or marked done: a
    phase's commit is never its base.
    - No reviewer is asked. The controller records one critical finding itself, that the loop
      produced no reviewable change, and a repair gets it like any other.
    - Where the tree is still the base's after that repair, it is yours to rule on: one more
      repair round, or block. There is nothing to decline and
      nothing to commit, also when the phase's work was already done by an earlier one: block
      it and decide what becomes of the phase.
  - It stops after `--until`'s phase, when a phase blocks, when no phase is left, or when you
    stop it. Once the last phase is done, it runs final acceptance on the committed tip; a
    worktree with uncommitted changes is refused, and nothing runs.
    - Regressions are the commands a done phase, the plan or the checks promise that fail at
      the tip. The first time, the loop adds one fix phase for them without asking (marked
      `fix, from final acceptance` in `phases.md`), runs it like any phase, and runs final
      acceptance again.
    - A failure after a fix phase, or one with only gaps (a requirement the verifier finds
      unmet, or its blockers), is yours to rule on:
      - fix it (regressions only): another fix phase, then final acceptance again
      - discuss: an open decision is written and the loop stops
      - accept: with regressions the deliverable becomes unverified until a later final
        acceptance passes; with only gaps you judge the outcome delivered, and it passes
      - stop: nothing is recorded
    - Until a final acceptance passes or you accept one, the objective is `verify`, and the
      next `/obj loop` runs it again. The ruling is recorded as a decision with its source
      (`final acceptance after P4`).
  - With instructions, the conversation first writes one ad-hoc phase (title, goal, 1–3
    acceptance commands). The phase is validated against the plan and runs first, without the
    planner.
  - An interrupted phase stays `active` and resumes from its last completed step. If an
    interrupted implementation left the tree dirty, the loop revalidates that work rather than
    redoing it.
- `/obj run [P<n>…]` builds in parallel, by dependency, every pending phase that can run, or
  only the named ones. A named phase's dependencies must be done or named too. It starts after
  one Yes/No naming the phases, the concurrency and the models.
  - It freezes its inputs when it starts: the objective, the decisions the phases cite, the
    plan's interfaces and final acceptance, the phases, and `.orca/checks.json` with its digest.
    Editing any of them never changes a running run.
  - It cuts the integration branch `feature/<slug>-R<n>` from `feature/<slug>`. Each phase is
    built in its own worktree `orca-<slug>-P<n>` on `feature/<slug>-P<n>`. The objective
    worktree stays idle and must be clean when the run starts.
  - Nobody rules mid-run. A phase can't finish when its planner fails again after its replan,
    or when its review ends where the loop would ask you. Such a phase becomes `blocked` on a
    new open decision once independent work is done.
  - When the run drains, `feature/<slug>` is fast-forwarded from inside the objective worktree
    and provisioned again. Delivered phases are `done` with their merge commit, and the rest
    are `pending` again. The run's worktrees and branches are removed. Partial success lands
    what was delivered.
  - A run interrupted with the session leaves its phases `active`, and the next `/obj run`
    resumes and drains it.
- `/obj stop` asks how to stop the loaded objective's loop or run:
  - now
  - at the next checkpoint: a loop's phase stays active, and the next `/obj loop` resumes it
  - after the work in flight: the loop's current phase commits, and a run starts no new phase

  A run drains either way. In chat, "stop after P4" is the loop's `--until`.
- `/obj status` prints the loaded objective's digest: its state, each phase's live row, open
  decisions and the executor, without a model turn.
- `/obj archive` lands or sets aside the loaded objective and unloads it. It first asks a
  Yes/No naming what goes and what is kept.
  - An objective that landed loses its worktree and branch. Landed means every phase is done,
    `feature/<slug>` is merged into the trunk, and nothing is uncommitted.
  - Any other objective is set aside: a dirty tree becomes one `wip:` commit, the tip is kept
    at `refs/orca/archive/<slug>`, then the worktree and branch go.
  - It refuses while a loop, run or planning pass holds the objective, while an interrupted
    run's phases are active, and from inside the objective worktree.
  - `/obj archive --undo [<slug>]` recreates the branch from the kept tip; without a slug it
    opens a picker. The next `/obj open` adds the worktree back, provisioned.

### Repository verbs

- `/orca init` sets a repository up for Orca.
  - It checks the layout, pointing at `/worktree init` outside it.
  - It shows the provisioning and checks state.
  - It offers the doctor's deep pass, so a repository set up through it has both `.orca/setup`
    and `.orca/checks.json`.

  `/orca doctor` does the same diagnosis at any later time. It first offers to take over any
  lock an older Orca build left. See
  [Worktree provisioning and checks](#worktree-provisioning-and-checks).
- `/orca config` opens a tabbed menu; `tab` switches tabs.
  - General sets the default worktree, whose branch new objectives start from. It is the same
    setting as `/worktree default`.
  - Models is a grid of model and thinking level per row: `←→` pick the column and `space`
    cycles. You can also set it with
    `/orca config <row>|all|default <provider/id> [<thinking>]`, which prints the resulting
    table.

  The rows:

  | Row | Used by |
  |---|---|
  | `research` | objective research |
  | `spec` | the objective planner |
  | `reconcile` | plan review, and a run's wave reconciliation |
  | `plan` | a phase's planner |
  | `implement`, `review`, `repair` | both executors |
  | `verify` | final acceptance |
  | `doctor` | the setup agent |

  The table lives in `<root>/.orca/configs/orca.json`, shared by every worktree. A loop attempt
  or a run pins the models it started with.

### Objective states

States are derived from the records, never stored. An objective takes the first state that
holds:

| State | When |
|---|---|
| `archived` or `abandoned` | archived, either landed or set aside |
| `active` | a phase is active: an executor runs it, or it was interrupted |
| `planning` | a proposed plan awaits approval and no decision is open |
| `blocked` | a phase waits on an open decision |
| `discussing` | a decision is open, or there is no plan yet |
| `ready` | a phase is pending |
| `landed` | every phase is done and `feature/<slug>` is merged into the trunk |
| `verify` | every phase is done and no final acceptance was settled since the last one: `/obj loop` runs it |
| `idle` | every phase is done and its final acceptance passed or was accepted |

One executor runs at a time. While a loop or run holds an objective, its phases are `active`,
and `/obj loop`, `/obj run` and `/obj plan` are refused for it.

### The conversation

The discussion uses the objective tools, each naming the loaded objective's key:

| Tool | Does |
|---|---|
| `obj_research` | the one research pass |
| `obj_update` | reads the digest or a section; writes the outcome, requirements, non-goals, constraints and direction |
| `obj_decide` | adds or updates a decision |
| `obj_investigate` | runs a read-only research or audit agent at the branch tip |
| `obj_context` | reloads the objective's digest, state, records and research, the model defaults and the default base |
| `obj_plan` | runs the planning gate (`/obj plan`) |
| `obj_loop` | starts or resumes the loop (`/obj loop`) |
| `obj_run` | `start` (or resume) a run, or report its `status` (`/obj run`) |
| `obj_stop` | stops the running loop or run (`/obj stop`) |

The conversation starts planning or execution only when you say go. It never approves a plan in
chat, and never runs `/pr create` or `/obj archive`.

**Smaller scope, always.** Ambiguity resolves to the narrower reading that still meets every
requirement; a requirement is never dropped. This rule is fixed in the planner's, implementer's,
repair's and reviewer's prompts, and the reviewer does not count that reading as a defect. When
the reading an implementer chose changes behavior, it is recorded as a decided decision
(`source: P3 (smaller scope)`). That way it shows in the digest and can be overturned. In a loop,
a decision the narrower reading cannot make, because only you can choose between two readings
that ship different behavior, is put to you as the stage's question instead.

### How a phase is built

Both executors run the same pipeline for each phase:

1. The phase's planner plans against the code that already holds the phase's dependencies. An
   ad-hoc phase skips this step.
2. The implementer writes the change.
3. The controller runs the phase's acceptance commands, plus every `phase` check of
   `.orca/checks.json`, on the staged tree.
4. An independent reviewer judges the diff. It checks it against the phase's requirements, the
   plan's interfaces, and the binding outcome, constraints and direction. It sees the check
   results only as evidence.
5. Repair rounds follow, each reviewed again: at most two in a run, where an item that still
   blocks then stops; as many as it takes in the loop, where the stall rule asks you instead
   (see `/obj loop`).
6. The commit holds exactly the reviewed tree. In the loop, a commit that a hook refuses or
   rewrites goes back to repair and review; a run's item stops on it instead. A loop phase
   whose tree is its base's is never reviewed clean or committed; a run's item commits it.

The controller owns the gates:

- Only critical or high findings and failing checks block. A failing check reaches repair with
  its output. In the loop, a check you accepted at a ruling no longer blocks.
- A repair may decline a finding with its reason, which a run's next review weighs. In the
  loop a repair's decline of a medium or low finding stands, and no later review raises it
  again; its decline of a critical or high finding is put to you. A finding you decline at a
  loop's ruling is settled instead.
- The reviewer hunts for real defects and says what triggers each. A reachable but rare path
  is at most medium unless it loses data or opens a security hole, and a review that finds
  nothing blocking is a legitimate result: severity is never inflated to have found
  something.
- A blocking finding whose fix belongs in the plan or in another phase stops the phase rather
  than spend a repair round.
- The phase also stops rather than spend its remaining rounds on the same evidence. That
  happens when a repair leaves the tree unchanged and the review repeats a blocking finding, or
  when a check fails again.
- Open medium or low findings get one repair round of their own. Whatever survives is
  reported. A run reviews that round again; in the loop no review follows it.

In a run, phases are planned in readiness waves:

- A wave is planned once everything it depends on is in the integration branch.
- A wave of two or more phases has its plans reconciled. A conflict gets one replan, and a
  conflict that survives travels with the phase into its review.
- At most the run's concurrency of phases work at once.
- Publication into the integration branch is serialized and verified. A candidate merge is
  checked in a detached worktree, and only a clean, unoccupied target is updated.

Final acceptance runs only when the executor leaves every phase done. It runs the `verify` row,
every `final` check, and the plan's final acceptance. A failure never discards the deliverable.
A run's failure makes it unverified. The loop's final acceptance also runs every phase check
and every done phase's own acceptance again, since a later phase may have broken an earlier
one, and gives the verifier the decided decisions. It passes over a red check in the
objective's baseline or accepted for a phase, and tells the verifier which. Its failure becomes
a fix phase or your ruling (see `/obj loop`), and makes the deliverable unverified only when
you accept it with regressions. When it passes, it restores a deliverable that was unverified
only for such a check or for an earlier failed final acceptance.

### Report and delivery

Each objective keeps `report.md`. It is rewritten when a phase is done or blocked and when a run
drains. It gives:

- the deliverable `feature/<slug>`, marked `verified` or `unverified — P3 (<sha>) <why>`. The
  mark goes down after a commit anyway, a check carried red through a phase, or a failed final
  acceptance (a run's, or a loop's you accepted). Only a passing loop final acceptance brings
  it back, and never after a commit anyway; a restored mark keeps what it was unverified for.
- once every phase is done, the final acceptance: `pending`, `passed on <sha>`, or `failed on
  <sha>, accepted as it is`
- the baseline, when it has entries: each check accepted as known red at the base, with what
  in it is red, your reason and the ruling that accepted it
- per phase: the executor (`loop` or `run R<n>`), commit, decisions, review rounds, repairs,
  declines, unresolved findings, checks and usage
- what is blocked, and on which decision
- the follow-ups `F1`, `F2`, …: open medium or low findings, and findings whose fix belongs
  outside the phase. Each is numbered once and never reused. A decision that cites `F<n>` takes
  it off the list.

`/pr create` on an objective's branch drafts from the objective's outcome, its decided decisions
and `report.md`. It refuses while a phase is pending, active or blocked, or when no plan is
installed. Merging and `/obj archive` stay yours.

### Storage

Everything lives under `<root>/.orca/pi/`. The JSON records are validated on every read. The
Markdown is rendered from them on every write and is for reading only:

```text
.orca/pi/objectives/<YYYYMMDD-HHMMSS>-<slug>/
├── objective.json   decisions.json   plan.json   report.json   journal.jsonl
├── objective.md     decisions.md     phases.md   report.md
├── plan/            proposed-<n>.json and review-<n>.json, one per planning pass
├── research.json    investigations/<n>.json
└── loop/            the loop's per-phase attempts (P<n>/<k>/) and final acceptance (final/<tip>-<k>/)
.orca/pi/runs/<objective key>-R<n>/   a run's manifest, frozen snapshot, journal and report
```

The agents of a run or a loop attempt keep their transcripts and usage sidecars under its own
`agents/`. The objective's spend in the `o` view adds all of them up.

### The `o` view

The obj mode: a screen in place of the chat. With an objective loaded, it shows the objective
live:

- a header: title, state, branch, spend, deliverable, executor, runs
- one row per phase: `✓ done <sha>`, `● implement · review r2 · run R1`, `◌ pending`,
  `✕ blocked on D7`
- the open decisions
- the agents of the running (or interrupted) loop or run

The view never moves the session. It stays where Pi was opened, the agents run in the
objective's worktrees, and `/worktree switch` is the way into one. With no objective loaded, the
view lists the objectives grouped by state, with archived ones counted, then the legacy runs.

| Key | Action |
|---|---|
| `i` | Focus the phases |
| `j` / `k` | Move the agent cursor |
| `enter` | Open the agent's transcript; in the list, open the objective or run (`/obj open`) |
| `l` / `a` / `c` | Send `/obj open`, `/obj archive`, `/orca config` |
| `esc` | Pop back, then leave |

The transcript follows the cursor. A running agent streams live, drawn like the chat. One that
has finished shows the tail of its `.txt`. Spend is in the agents pane's `↑in ↓out $cost` form.

The footer says what an objective's executor in this session is doing:

- `⠋ orca P3/6 review` for a loop
- `⠋ orca run 2/4` for a run
- `⠋ orca final acceptance`
- `! orca needs input` while a ruling waits
- `■ orca stopping` once asked to stop

The chat gets an `OBJECTIVE` line for each phase done or blocked, each fast-forward of the
objective branch by a run, and each installed plan.

### Prerequisites and safety

- The bare layout.
- `/obj loop` and `/obj run` refuse without a valid `.orca/checks.json` holding at least one
  `phase` check; run `/orca doctor` to create it. `/obj new` and the discussion work without
  it.
- Prefer dependency and output directories outside the tree. A check that changes tracked files
  or leaves visible untracked files fails.
- Do not check out `feature/<slug>-R<n>` or a phase's branch elsewhere while a run builds them.
- Each stage runs a fresh Pi child with pinned models and a restricted tool set. That is not an
  operating-system sandbox.

### Stopping and recovery

An executor lives in the Pi session. While a loop or run executes, these are refused with a
notice naming the objective: switching worktree or session, forking, `/new`, and `/resume`.
Wait for the executor, or stop it with `/obj stop`.

Reloading or quitting cannot be refused. A loop stops at once, and a run stops without
draining. Both leave their phases `active`, and the next `/obj loop` or `/obj run` resumes them
from their checkpoints.

The executor holds the objective's lock and touches it every two seconds. If Pi dies abruptly:

- Every process it started stops within 5 seconds, because each runs behind a gate that watches
  Pi's pipe.
- About 15 seconds after Pi's last sign of life, the phase row reads `● interrupted`, and the
  next start takes the lock over.
- A journal line the crash cut short is ignored. The next write moves its bytes to a
  `*.torn-<time>` file beside the journal.

A run that stopped on an inconsistency it could not reconcile keeps its phases active. The
reason is in its journal.

### Worktree provisioning and checks

`git worktree add` materializes tracked files only, so a new worktree has no dependencies and
none of the untracked `.env`s. Two files beside the bare repository close that gap. They are
shared with the [Claude Code orca plugin](https://github.com/miguelbacalhau/orca), so one
approved script and one secrets tree serve both tools:

- `<root>/.orca/secrets/` is a mirror tree you fill. A file's path inside it is its destination
  inside every worktree: `.orca/secrets/apps/api/.env` goes to `<worktree>/apps/api/.env`.
  - Each file is placed as a relative symlink, and only where `git check-ignore` says the
    destination is ignored.
  - An existing file or someone else's symlink is never overwritten.
- `<root>/.orca/setup` is a machine-local script, never committed.
  - It runs as `bash .orca/setup` with cwd = the worktree and stdin closed.
  - A 900-second cap kills the whole process group.
  - It sees `ORCA_WORKTREE`, `ORCA_REPO_ROOT`, and `ORCA_ARRIVAL` (`created`, `reused`, or
    `integrate`).
  - It must be idempotent and cheap when warm, and safe with several copies running at once.
  - It must be free of servers, watchers, fixed ports, shared-database migrations, and prompts.
  - It must leave tracked files byte-identical and `git status` clean: no lockfile rewrites,
    only ignored outputs.

After every `worktree add`, secrets are placed first and the script runs second. That covers
`/worktree add` and `/worktree init`, an objective's worktree, every phase worktree, and each
integration candidate. Research, planning and investigation snapshots get the script but no
secrets, and a phase's review runs with its secret links stripped.

Provisioning is advisory. A failure is a warning, a `provision` event in the run's journal, and
a `Provisioning:` line in the next agent's prompt; it never fails a phase. Research reports a
readiness line saying whether the script and `.orca/checks.json` are current. It warns, and
points at `/orca doctor`, when either is absent, hand-written, invalid, or drifted from the
sources it was derived from.

`/orca doctor` is the repository's setup agent:

1. A read-only agent reads the repository's own evidence: an existing setup script, the
   devcontainer, CI, lockfiles, package scripts, the README.
2. The extension proves each candidate in a throwaway worktree at the trunk tip: install, the
   repository's build or typecheck, and a clean-tree check, with at most two repair rounds.
3. Only a verified candidate is offered, as a diff against the installed script. Only your
   approval writes `.orca/setup`, with its provenance header.

The doctor never writes into `.orca/secrets/`; its report names the files the install expects.

The same pass derives the repository's checks, `<root>/.orca/checks.json`. This file is also
machine-local and never committed. It holds a list of `{ id, run, timeout, gate }`, with the
sources the checks came from fingerprinted under `provenance`.

- Checks belong to the repository, not to an objective. `phase` checks gate every phase (each
  review round and every publication). `final` checks run only in final acceptance.
- Fine-grained ids beat one aggregate, because a failing check names itself in the evidence
  repair gets.
- Each check is proven in the provisioned throwaway worktree. It must exit 0 on the trunk,
  finish within its timeout (in seconds), run with stdin closed, and leave `git status` and the
  tracked bytes untouched. A check still failing after the repair rounds is left out and named
  in the report.
- The approval shows both files, with the checks as a diff against the installed ones. You can
  approve both files, or either one on its own.

A phase still carries its own acceptance commands.

### Legacy runs

Legacy runs are the runs launched before objectives existed. They started with an interview, a
brief and a launch dialog, which `/obj new` has replaced.

- They stay under `<root>/.orca/pi/runs/` and are listed in the `o` view under "Legacy runs".
  They can be read and archived, but are never resumed. Drain or finish an in-flight run before
  upgrading.
- `/obj open <run id>` (or `enter` on its row) shows one read-only: its header, work items,
  agents and transcripts. `e` shows its recent events.
- `/obj archive` then hides it, after a Yes/No, and keeps its reports, journals and worktrees.
- A run whose records cannot be read is a `✕` row naming the reason. Remove its directory to
  drop it.
- `/pr create` on a legacy run's branch still drafts from its report.
- Their states read as before: `⠋ running`, `! needs input`, `? unobserved`, `■ interrupted`,
  `■ cancelling`, `✓ done`, `✕ blocked`, `✕ failed`.

## Theme

`themes/onedark.json` is Atom's One Dark in truecolor, for terminals that support it, and says
it is a dark theme. Select it with `/settings` or `"theme": "onedark"` in `settings.json`.

- It tints message and tool boxes.
- It draws tool output in a lighter gray than comments (`#9da5b4`), so the output stays
  readable on its box.
- It draws `muted` text in `#7f848e` rather than the comment gray, so it still reads on a
  selected row.

Each of this package's modes has its own color, a One Dark hue the extension draws itself, so
the hues hold under any dark theme, this one or another. Under a light theme, where those hues
are too pale to read, each mode draws in a Pi key instead. Normal mode is green.

| Mode | Color | Under a light theme |
|---|---|---|
| insert | blue | `mdLink` |
| cmd | red | `error` |
| shell | yellow | `warning` |
| git | orange | `syntaxString` |
| obj (and the `OBJECTIVE` and `ORCA` chips) | purple | `customMessageLabel` |
| agents | pink | `thinkingMedium` |
| pick | yellow | `warning` |

The same colors tint each mode's chip in the chat. Git's orange colors every branch name, in the
footer, the git view, and the `o` view. The `:` line draws a recognized command name in blue,
or in Pi's `accent` under a light theme. Each light-theme key in the table is picked for its hue
in Pi's built-in themes.

Within a mode, `muted` is for secondary text and metadata (times, counts, models,
descriptions). `dim` is for decoration only: separators, borders, placeholders, and empty
states, which read like `(no agents yet)`. Box titles are bold plain text.

## Development

```sh
bun install
bun run ci        # typecheck + lint + test
bun run demo:full # launch Pi with this clone loaded as a package
```

`.pi/extensions` is a committed symlink to the repository root, so running `pi` here loads the
extension in place (approve the trust prompt, or pass `-a`). Edit a module and run `/reload` to
pick the change up. [`demo/README.md`](demo/README.md) lists the demo harnesses, one per module.

### How it is built

Everything that ships is under `src/`, in four layers that import only downward:

- `core/` holds libraries with explicit inputs: worktrees, GitHub, subagents, picker, menu,
  layout, command, state, theme, workflow, execution, scheduler, integration, provision, and
  notice. It also holds the modal editor and the footer, header, mentions, and rules
  registrars.
- `session/` holds what a session knows and says about each domain: the worktree and GitHub
  read models, `/worktree`, `/commit`, `/pr`, and the agents' notices.
- `workflows/orca` is the one workflow, with its subagent definitions under `agents/`.
- `modes/` holds three modes, which own only their view.

`src/index.ts` wires them in a fixed order; nothing is discovered at runtime. Each module is
consumed only through its `api.ts`. The rules are in [`AGENTS.md`](AGENTS.md). Tests live under
`tests/`, mirroring the source tree.

### Releasing

Bump `version` in `package.json` and the tag in [Install](#install), then push a `v*` tag. The
release workflow creates a GitHub Release for it. The tag is the ref that
`pi install git:github.com/miguelbacalhau/orca.pi@vX.Y.Z` resolves against.

## License

MIT — see [`LICENSE`](LICENSE).
