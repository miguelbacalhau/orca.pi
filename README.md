# orca.pi

A [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent) package: one extension,
entered through `src/index.ts`, plus the `onedark` theme. There is no build step; Pi loads the
TypeScript directly.

## Install

```
pi install git:github.com/miguelbacalhau/orca.pi@v0.1.0
```

Built and tested against Pi 1.0.3.

## What you get

**A modal editor.** The extension takes over Pi's editor with normal, insert, cmd, and shell
modes. Cmd mode (`:`) is where commands run — Pi's `/` commands as well as the `:` commands the
extension registers — with a completion menu above the input. Shell mode (`!`, labelled SH) runs Pi's `!` bash
lines, completing `@` file references. Insert mode refuses `/` and `!` lines. From normal mode,
`g` opens the git view and `o` the Orca view. When a command asks for a decision, the input
switches to pick mode (labelled PICK): the input holds the question and the choices, `enter` picks and `esc` cancels, and the mode you were in comes back afterwards. A plain question
is Yes/No. Orca shows the document it asks about (a launch brief, a breakdown, the doctor's
report) in the chat first and asks Approve/Decline; what came of it is the one line that
follows, or, for a decline that changes nothing, one dim `Declined: <title>` line.

**Worktrees as a first-class citizen.** The extension expects a bare-repo layout: `.bare/` holds
the repository and every worktree sits beside it. `/worktree init` gives a conventional
repository that layout in place (it moves `.git` to `.bare`, checks the branch out as a sibling
worktree, and offers to delete the old files), or clones a URL into it with
`/worktree init <url> [<path>]`. Every mutating step confirms first. Then `/worktree` picks a
worktree to switch to; `switch`, `default`, `add`, `remove`, and `merge` do what they say;
`/commit` commits everything pending, drafting the message with a subagent when none is given;
`pi --worktree <name>` starts in a worktree; and `:wt` is the modal alias. Outside the layout
every verb, and `/orca`, points at `/worktree init`.

**Pull requests through `gh`.** `/pr show`, `comments`, `checks`, `web`, `refresh`, `create`, and
`ready` act on the active worktree's pull request; `:pr` is the alias. Only `/pr create` opens
one, drafting its title and body with a subagent. Everything degrades to silence when `gh`,
auth, or a GitHub `origin` is missing.

**A git view on `g`.** A screen in place of the chat: worktrees on the left, the active
worktree's status and as much of its log as fits on the right, with the mode box and the input
staying at the bottom. `w` focuses the worktree list; `j`/`k` move; `enter` switches; `d` sets
default, `x` removes, `m` merges the selection into the active worktree; `a` adds, `c` commits,
`r` refreshes. With GitHub reachable a Pull requests box under the worktrees lists every open
pull request: its number, check verdict, review decision, and branch. The number is a link, so
clicking it opens the pull request; `tab` moves between the two lists, and `enter` on a pull
request — or `o` anywhere — opens it in the browser. `v` opens the selected pull request's
review, its unresolved threads filling the screen (`A` includes resolved and bot threads, `p`
refetches). `esc` pops the review, clears focus, then leaves.

**Live agents.** `a` fills the screen with the live transcripts of every subagent this session
is running, Orca's stage agents included, side by side and drawn like the chat: markdown
replies, tool calls with their results, and tokens as they stream. A roster on the left lists
them; `j`/`k` move its cursor, `space` hides or shows an agent, and `tab` cycles pane focus.
`enter` zooms a pane, `ctrl-u`/`ctrl-d` scroll it and `G` follows again, `ctrl-o` expands tool
output and prompts, `t` shows thinking, `r` toggles the roster, and `x` dismisses a finished
agent. A finished agent leaves the screen unless it has focus; a failed one stays, marked `✕`,
until dismissed. A pane's title ends with the agent's spend, `↑12.3k ↓4.5k $0.12`: fresh input
(cache reads and writes left out), output, and the cost once it is known. Each spawn also leaves `<id>.txt` and `<id>.json` under `.pi/subagents/`.

**A status footer.** Directory, branch (in git's color), session name, extension statuses, the
session's token totals as Pi shows them (`↑` input, `↓` output, `R`/`W` cache reads and writes,
`950`, `38.2k`, `1.2M`) and its cost, then the context window's share in use, model, and thinking
level. The share turns yellow above 70% and red above 90%, as in Pi's own footer. On a narrow
terminal the session name gives way first, then the cost, then the token totals; the share
stays with the model. While this session executes an Orca run, it shows a short indicator in
its status color: `⠋ orca spec`, `⠋ orca implement 3/7`, `! orca needs input`, or
`■ orca cancelling`. Once a run pauses for you, `! orca needs input` stays until it no longer
waits or another run starts.

**Chat lines that say who spoke.** What a mode leaves in the chat leads with a solid chip in that
mode's color: `ORCA` on Orca's context lines, its tool calls, and a run's outcome; `GIT` on a
worktree added, removed, or merged, a commit, and a pull request opened or marked ready; `AGENTS`
when a subagent of this session that no workflow owns fails, unless its spawner reports the
failure itself: `/commit` and `/pr create` say a failed drafter once, in their own error, with
where its transcript is. A `✓`, `!`, or `✕` after the chip
gives the outcome. These lines are session entries, so they come back on `/resume` and never
reach the model; progress and replies to a query stay Pi's own transient lines.

**Orca**, the feature workflow, described next.

## Orca

`/orca` runs a feature from a one-line idea to a reviewed, integrated branch, with every child
agent in its own worktree. `:orca` is the modal alias; a bare `/orca` prints the verbs. A
mistyped verb gets a one-line list of the verbs, and wrong arguments only that verb's usage, as
with `/worktree` and `/pr`.

- `/orca new [--base <ref>] <idea>` creates an objective: branch `feature/<slug>` from the
  base (the default worktree's branch unless named), worktree `orca-<slug>` provisioned in the
  background, and its records under `<root>/.orca/pi/objectives/<key>/`. It researches the idea
  in an isolated snapshot of the base and discusses it in the main conversation, writing the
  outcome, requirements, non-goals, constraints, direction and one decision per question as it
  goes. When you say go and no decision is open, it plans (below), and once a plan is
  installed the loop builds it. Parallel runs over objectives come in a later release; until
  then runs keep their own entry point below.
- `/orca open [<slug>]` loads an objective into this session (a picker without a slug) and
  prints its digest. Starting Pi, or switching, into `orca-<slug>` loads it by itself. `/orca
  status` prints the loaded objective's state, phases and open decisions without a model turn.
- `/orca plan` (or saying go in the discussion) runs the loaded objective's planning gate. The
  planner (the `spec` row of `/orca config`) explores a read-only snapshot of the objective
  branch and writes the whole plan: phases sized as one reviewable commit each, independent
  where possible, with dependencies, files, the requirements and decisions each realizes and
  acceptance commands, plus interfaces, constraints and direction with citations, and final
  acceptance. A plan that fails validation goes back to the planner once. The plan review (the
  `reconcile` row) checks it against the objective, its decisions and the code; critical or
  high findings get one revision, which is final. You then approve the rendered plan, with the
  review's findings, in a dialog: approving installs it as `plan.json` (`phases.md`); declining
  keeps the proposal and the objective lists as `planning` until you plan again. It refuses
  while a decision is open, a phase is active, or an executor (loop or run) holds the objective.
- `/orca loop [--until P<n>] [<instructions>]` (or saying go on a planned objective) builds the
  pending phases one after another in file order, inside the objective worktree, one commit per
  phase on `feature/<slug>`: the item planner, the implementer, the phase's acceptance plus
  every `phase` check of `.orca/checks.json` (it refuses without the file; run `/orca doctor`),
  an independent review and repair rounds, then a commit of exactly the reviewed tree. Where a
  run would stop the phase (a disputed finding, a check failing again, repair rounds spent, a
  fix that belongs in the plan) you rule in a pick: one more repair round, decline the finding
  with a reason the next review weighs, commit anyway (the deliverable becomes unverified), or
  block (an open decision is written, the phase is `blocked`, the loop stops). Every ruling is
  recorded as a decision. It stops after `--until`'s phase, when a phase blocks, or when none
  is left, and then runs final acceptance (the `verify` row and the `final` checks). Each
  phase's line lands in `report.md`. Checkpoints live under the objective's `loop/P<n>/`, so an
  interrupted phase resumes from its last completed step, revalidating a dirty tree an
  interrupted implementation left. With instructions, the conversation first writes one ad-hoc
  phase (title, goal, 1–3 acceptance commands), validated against the plan, and runs it first
  without the planner.
- `/orca run [P<n>…]` builds the loaded objective's pending phases that can run (or the named
  ones, whose dependencies must be done or named too) in parallel by dependency, after one
  Yes/No naming the phases, the concurrency and the models of `/orca config`. It freezes its
  inputs when it starts (the objective, the decisions the phases cite, the plan's interfaces and
  final acceptance, the phases, and `.orca/checks.json` with its digest), cuts the integration
  branch `feature/<slug>-R<n>` from `feature/<slug>`, and builds each phase in its own worktree
  `orca-<slug>-P<n>` on `feature/<slug>-P<n>`, in readiness waves: a wave is planned once its
  dependencies are in the integration branch, and reconciled when it holds two or more phases.
  The objective worktree stays idle and must be clean when the run starts. A phase whose
  planner fails again after its replan, or whose review ends where the loop would ask you,
  becomes `blocked` on a new open decision once independent work is done. When the run drains,
  `feature/<slug>` is fast-forwarded from inside the objective worktree and provisioned again;
  delivered phases are `done` with their merge commit, the rest `pending` again; when the run
  leaves every phase done, final acceptance runs first on the integration tip, and a failure
  makes the deliverable unverified without discarding it. Its worktrees and branches are then
  removed. The run holds the same executor lock as the loop, so the two exclude each other; a
  run interrupted with the session stays `active`, and the next `/orca run` resumes it.
- `/orca stop` asks whether to stop the loop now (at its next checkpoint; the phase stays
  active and the next `/orca loop` resumes it) or after the current phase commits; for a run,
  now (at its next checkpoint) or after the phases in flight, and either way the run then
  drains, landing what was delivered.
- Each objective keeps `report.md`, rewritten when a phase is done or blocked and when a run
  drains: the deliverable `feature/<slug>`, `verified` or `unverified — P3 (<sha>) <why>` (it
  only ever goes down, after a commit anyway or a failed final acceptance); per phase the
  executor (`loop` or `run R<n>`), commit, decisions, review rounds, repairs, declines,
  unresolved findings, checks and usage; what is blocked and on which decision; and the
  follow-ups `F1`, `F2`, …: open medium or low findings and findings whose fix belongs outside
  the phase, numbered once and never reused. A decision that cites `F<n>` takes it off the list.
- `/pr create` on an objective's branch drafts from its outcome, its decided decisions and
  `report.md`, and refuses while a phase is pending, active or blocked (or no plan is
  installed). Other branches draft as before.
- `/orca archive` lands or sets aside the loaded objective, after a Yes/No naming what goes and
  what is kept, and unloads it. One that landed (every phase done, `feature/<slug>` merged into
  the trunk, nothing uncommitted) loses its worktree and branch. Any other is set aside: a dirty
  tree becomes one `wip:` commit, the tip is kept at `refs/orca/archive/<slug>`, then the
  worktree and branch go. It refuses while a loop, run or planning pass holds the objective,
  while an interrupted run's phases are active, and from inside the objective worktree.
  `/orca archive --undo [<slug>]` (a picker without a slug) recreates the branch from the kept
  tip, and the next `/orca open` adds the worktree back, provisioned. With no objective loaded,
  `/orca archive` archives the selected run as below.
- `/orca prepare <description>` researches the idea in an isolated snapshot and interviews you in
  the main conversation for a run: outcome, requirements, non-goals, direction, constraints, and how much
  doubt should stop the run. The interview ends in one launch dialog that binds the brief, base
  ref, per-stage models, reviewer, checks, and limits. Approving creates the run and starts
  execution right where the session is; declining creates nothing.
- `/orca list [<id>]` selects a run across the repository's worktrees and loads its context
  here, without starting anything or changing worktree. Selection is not execution ownership,
  and it lasts for this Pi session only: `/new`, `/resume`, `/fork`, `/reload`, a worktree
  switch, or quitting clears it, and `/orca list` selects again. An unfinished interview does
  not survive either; its saved revisions stay on disk and `/orca prepare` starts it over.
- A run whose records cannot be read or validated (a corrupt journal line, a torn journal
  tail, an unreadable reservation, metadata, control file, or preparation launch) is a `✕` row,
  listed last. It can never be selected, and every other run, the footer, the `o` view and
  `/pr create` keep working. Picking a `✕` row offers to dismiss it: its records move, never
  deleted, under `<root>/.orca/pi/broken/<key>/`. Dismissal is refused while any lock exists
  for them, shown as `owned; not dismissable`; an interrupted dismissal stays hidden and
  completes when dismissed again.
- Run worktrees sit beside yours, named after the slug the way the Claude plugin names them:
  `orca-<slug>` is the base, `orca-<slug>-W1` an item, and the item branches are
  `feature/<slug>-W1`. The base is kept when the run finishes, so a new run with the same slug
  is refused until you remove it or pick another slug. Reach it with
  `/worktree switch orca-<slug>`. Earlier versions forked the conversation into the base
  worktree's session directory; `/worktree remove orca-<slug>` deletes those conversations with
  it.
- `/orca status`, with no objective loaded, prints the selected run's status, phase, and
  pending blockers without a model turn.
- `/orca retry` opens a chat discussion of a specification or planning blocker. The assistant
  explains the problem, proposes corrections, and runs research or an audit when needed. An
  explicit instruction such as "use the recommended fix and retry" authorizes one revision.
  Implementation, integration, and verification failures are terminal.
- `/orca cancel` asks, after a Yes/No question, the run this session is executing (or, with
  none, the selected run) to stop at its next checkpoint; it can be continued later.
- `/orca archive`, with no objective loaded, hides the selected drained run, after a Yes/No
  question, and clears selection, keeping its reports, journals, and worktrees. Completion never
  archives automatically.
- `/orca init` sets a repository up for Orca: it checks the layout (pointing at
  `/worktree init` outside it), shows the worktree provisioning state, and offers the doctor's
  deep pass. `/orca doctor` does the same diagnosis at any later time. See
  [Worktree provisioning](#worktree-provisioning).
- `/orca config` opens a tabbed menu (`tab` switches). General sets the default worktree, the
  same setting as `/worktree default`; new runs branch from its branch unless the interview
  is told otherwise. Models is a grid of model and thinking level per stage (`←→` pick the
  column, `space` cycles), also settable as
  `/orca config <stage>|doctor|all|default <provider/id> [<thinking>]`, which prints the
  resulting table. The doctor row is not
  a run stage: it picks the model `/orca doctor` runs on. The table lives in
  `<root>/.orca/configs/orca.json`, shared by every worktree, and is only the interview's
  proposal: a run pins the models its launch dialog approved.

**Run states.** The footer, the `o` view, `/orca list`, `/orca status`, and a run's closing
line in the chat say a run's state the same way: `⠋ running` in the accent color; `! needs
input`, `? unobserved`, `■ interrupted`, and `■ cancelling` in yellow; `✓ done` in green, the
only state that is green; `✕ blocked` and `✕ failed` in red. Phases read `preflight`, `spec`,
`implement`, and `verify` everywhere; the run's records keep their own names. Items are planned
during `implement`, each as it becomes ready, and a work item waiting for its turn reads
`pending`. Runs from earlier builds also show a `plan` phase.

The `o` view is a screen in place of the chat. With an objective loaded it shows it live: a
header (title, state, branch, spend, deliverable, executor, runs), one row per phase (`✓ done
<sha>`, `● implement · review r2 · run R1`, `◌ pending`, `✕ blocked on D7`), the open decisions,
and the agents of the running (or interrupted) loop or run. `i` focuses the phases and `enter`
switches to a phase's worktree: a running run phase's own `orca-<slug>-P<n>`, else the objective
worktree. Without one it lists the objectives grouped by state, archived ones counted, then the
legacy runs; `enter` opens an objective (`/orca open`) or selects a run (`/orca list`). A selected
legacy run shows as before: header, work items, and the agents taking the rest. `j`/`k` move the
agent cursor and `enter` opens that agent's transcript, which follows the cursor: a running agent
streams live, drawn like the chat, and one that has finished shows the tail of its `.txt`. `e`
opens a legacy run's recent events; `esc` pops back, then leaves. `l`, `a`, and `c` send `/orca
open`, `archive`, and `config`. Spend is in the agents pane's `↑in ↓out $cost` form.

The footer says what an objective's executor in this session is doing: `⠋ orca P3/6 review`
for a loop, `⠋ orca run 2/4` for a run, `! orca needs input` while a ruling waits, `■ orca
stopping` once asked to stop. The chat gets an `ORCA` line for each phase done or blocked, a
run's fast-forward of the objective branch, and an installed plan; `/orca status` prints the
digest with each phase's live row and the executor, without a model turn.

**How a run executes.** The spec and its dependency-ordered work items are frozen before
implementation. The spec carries everything in the brief that binds the work: the brief's
outcome, inputs, outputs and doubt rule are copied into it verbatim, and its constraints and
direction are restated for the codebase, each entry citing the brief's `C1`, `C2`, … or `D1`,
`D2`, … (numbered in brief order). A spec that leaves a brief requirement, constraint or
direction uncited goes back to the spec stage. An independent review checks the spec against the
brief; blocking findings get one automatic revision, which is final. From then on the spec is the
only authority: planners, implementers, reviewers and repairs read the spec, never the brief,
and resolve ambiguity with its doubt rule. Only the spec stage, its review, final verification
and a blocker's investigation read the brief. Items are planned in readiness waves: a wave is the
items that depend on exactly the same items, and it is planned once all of those are delivered
into `feature/<slug>`, starting with the items that depend on nothing. Each item of a wave gets
its own branch and worktree off that integrated tip, and its planner plans there, against code
that already holds everything it depends on; code another item owns is never by itself a
blocker. A wave's plans run in parallel and, when there are two or more, are reconciled only for
conflicts between them: a conflict gets one automatic replan of the wave, and one that survives
travels with the item into its implementation and review instead of stopping the run. The run
pauses for you only when a final spec revision is invalid or a wave's planner fails or reports a
blocker twice; work that does not depend on that wave finishes first, and the wave and its
dependents go on after your correction. A
completion-driven scheduler runs each planned item in the worktree it was planned in, at most the
launch's concurrency at once (planners included): implement, run
the item's acceptance checks and the project checks its integration names on the staged tree,
get an independent review, at most two repair rounds, and commit the exact reviewed tree. The
controller owns those gates: the reviewer judges the diff against the item's requirements, the
spec's interfaces and the plan, sees the check results only as evidence, and never asks for more.
Only critical or high findings and failing checks block an item, and a failing check reaches
repair with its output. A repair may decline a finding with its reason, which the next review
weighs; a blocking finding whose fix belongs in the plan, the spec or another item stops the item
for a contract amendment instead of a repair round. When a repair leaves the tree unchanged and
the review repeats a blocking finding, or a check fails again, the item stops as unresolvable
rather than spend its remaining rounds on the same evidence. Open medium or
low findings get one repair round of their own, and whatever survives it is listed under the
report's unresolved findings. Publication into the run's `feature/<slug>` branch is serialized and verified:
a candidate merge is checked in a detached worktree and only a clean, unoccupied target is
updated. Final acceptance runs after everything lands, and a `report.md` is written with the
run's evidence under `<root>/.orca/pi/`. Its Usage section is read from the agents' sidecars
each time the report is rendered: tokens and cost per stage, split into completed and failed
or aborted attempts, the attempt count, and how many attempts reported nothing. Research
agents run before the run exists and are not counted. Merging into the base and opening a
pull request stay manual; `/pr create` on that branch drafts from the run's report. While a
run executes, its owner touches the run's lock every two seconds; a run whose owner is alive
but stopped beating shows as unobserved, and one whose owner is gone shows as interrupted.

**Prerequisites.** Launch needs the bare layout, explicit integration check commands, and
optional setup and cleanup commands that return a candidate to exactly its initial state.
Prefer dependency and output directories outside the tree; changes to tracked files or visible
untracked files fail verification. Do not check out or register the run's `feature/<slug>`
branch elsewhere until the run has drained. Each stage runs a fresh Pi child with pinned models
and a restricted tool set; that is not an operating-system sandbox.

**Worktree provisioning.** `git worktree add` materializes tracked files only, so a new
worktree has no dependencies and none of the untracked `.env`s. Two files beside the bare
repository close that gap; they are shared with the Claude orca plugin, so one approved script
and one secrets tree serve both tools:

- `<root>/.orca/secrets/` is a mirror tree you fill: a file's path inside it is its destination
  inside every worktree (`.orca/secrets/apps/api/.env` → `<worktree>/apps/api/.env`). Each file
  is placed as a relative symlink, and only where `git check-ignore` says the destination is
  ignored; an existing file or someone else's symlink is never overwritten.
- `<root>/.orca/setup` is a machine-local script, never committed, run as `bash .orca/setup`
  with cwd = the worktree, stdin closed, a 900-second cap that kills the whole process group,
  and `ORCA_WORKTREE`, `ORCA_REPO_ROOT`, and `ORCA_ARRIVAL` (`created`, `reused`, or
  `integrate`) set. It must be idempotent and cheap when warm, safe with several copies running
  at once, free of servers, watchers, fixed ports, shared-database migrations, and prompts, and
  it must leave tracked files byte-identical and `git status` clean: no lockfile rewrites, only
  ignored outputs.

Secrets are placed first and the script runs second, after every `worktree add`: `/worktree add`
and `/worktree init`, every run worktree, and each integration candidate. Research and
investigation snapshots get the script but no secrets, and an item's review runs with its
secret links stripped. Provisioning is advisory: a failure is a warning, a `provision` event in
the run's journal, and a `Provisioning:` line in the next agent's prompt, never a failed run. The
launch dialog's readiness line says whether the script and `.orca/checks.json` are current, and
warns, pointing at `/orca doctor`, when either is absent, hand-written or invalid, or drifted from
the sources it was derived from.

`/orca doctor` derives the script. A read-only agent reads the repository's own evidence (an
existing setup script, the devcontainer, CI, lockfiles, the README), and the extension proves
each candidate in a throwaway worktree at the trunk tip: install, the repo's build or typecheck,
and a clean-tree check, with at most two repair rounds. Only a verified candidate is offered, as
a diff against the installed script, and only your approval writes `.orca/setup` with its
provenance header. The doctor never writes into `.orca/secrets/`; its report names the files the
install expects.

The same pass derives the repository's checks, `<root>/.orca/checks.json`, also machine-local
and never committed: a list of `{ id, run, timeout, gate }` with the sources they came from
fingerprinted under `provenance`. `phase` checks gate every item; `final` checks run only in
final acceptance. Each check is proven in the provisioned throwaway worktree: it must exit 0 on
the trunk, finish within its timeout (seconds), run with stdin closed, and leave `git status` and
the tracked bytes untouched. One still failing after the repair rounds is left out and named in
the report. The approval shows both files, the checks as a diff against the installed ones, and
approves both or either on its own. Until objectives replace the launch dialog, its checks and
final checks are prefilled from the file (`bash -c <run>`, timeouts in milliseconds).

**Cancellation and recovery.** The controller lives in the Pi session. While a run executes,
switching worktree or session, forking, `/new`, and `/resume` are refused with a notice naming
the run; wait for it or stop it with `/orca cancel`. Reloading or quitting cannot be refused and
still cancels and drains owned work, and a drained interruption resumes from
its checkpoints through the conversation. Blockers on the spec or planning leave the run
awaiting resolution for `/orca retry`; a planning blocker's investigation reads the tip its wave
was planned against. A run that reached planning under an earlier build, which planned every
item up front, cannot be resumed: it reports itself blocked, keeping its records, branch and
worktrees, and `/orca prepare` starts it over. If Pi dies abruptly, every process the run started
stops within 5 seconds: each runs behind a gate that watches Pi's pipe. About 15 seconds after
Pi's last sign of life, the run shows `interrupted` in `/orca list`, and asking to continue
takes over its locks and resumes from its checkpoints. A journal line the crash cut short is
ignored, and the next write moves its bytes to a `*.torn-<time>` file beside the journal. An
integration preparation the crash interrupted is prepared again. Locks left by an older Orca
build, whose processes were not tied to Pi, appear as one `✕` row in `/orca list`; picking it
lists them and takes them over once you confirm. A run that stopped on an inconsistency it
could not reconcile also shows `interrupted`, with the reason in its journal; if a checkpoint
cannot reconcile, start a new run rather than editing the frozen inputs.

## Themes

`themes/onedark.json` is Atom's One Dark in truecolor, for terminals that support it, and says
it is a dark theme. It tints message and tool boxes, draws tool output in a lighter gray than
comments (`#9da5b4`) so the output stays readable on its box, and draws `muted` text in
`#7f848e` rather than the comment gray so it still reads on a selected row. Select it with
`/settings` or `"theme": "onedark"` in `settings.json`.

It also defines `modeInsert`, `modeCmd`, `modeShell`, `modeGit`, `modeOrca`, `modeAgents`, and
`modePick`, keys beyond pi's own that give each of this package's modes its own color: blue,
red, yellow, orange, purple, pink, and yellow; normal mode is green. The same keys color each
mode's chip in the chat, and `modeGit` colors every branch name, in the footer, the git view,
and the `o` view. It also defines `cmdlineCommand`, blue, the color the `:` line draws a
recognized command name in; under a theme without it the line falls back to pi's `accent`.

Under a theme without these keys, each mode falls back to a pi key picked for its hue in pi's
built-in themes: insert to `mdLink`, cmd to `error`, shell to `warning`, git to `syntaxString`,
orca to `customMessageLabel`, agents to `thinkingMedium`, and pick to `warning`.

Within a mode, `muted` is for secondary text and metadata (times, counts, models,
descriptions) and `dim` for decoration only (separators, borders, placeholders, and empty
states, which read like `(no agents yet)`). Box titles are bold plain text.

## How it is built

Everything that ships is under `src/`, in four layers that import only downward. `core/` holds
libraries with explicit inputs (worktrees, GitHub, subagents, picker, menu, layout, command,
state, theme, workflow, execution, scheduler, integration, provision, notice) plus the modal
editor and the footer, header, mentions, and rules registrars. `session/` holds what a session
knows and says about each domain: the worktree and GitHub read models, `/worktree`, `/commit`,
`/pr`, and the agents' notices. Above it sit one workflow under `workflows/orca`, its subagent
definitions under `agents/`, and three modes under `modes/` that own only their view.
`src/index.ts` wires them in a fixed order; nothing is discovered at runtime, and each module is
consumed only through its `api.ts`. The rules are in `AGENTS.md`. Tests live under `tests/`,
mirroring the source tree.

## Local development

```
bun install
bun run ci        # typecheck + lint + test
bun run demo:full # launch Pi with this clone loaded as a package
```

`.pi/extensions` is a committed symlink to the repository root, so running `pi` here loads the
extension in place (approve the trust prompt, or pass `-a`). Edit a module and run `/reload` to
pick the change up. `demo/README.md` lists the per-module demo harnesses.

## Releasing

Push a `v*` tag: the release workflow creates a GitHub Release for it, which is the ref
`pi install git:github.com/miguelbacalhau/orca.pi@vX.Y.Z` resolves against.

MIT licensed — see `LICENSE`.
