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
`g` opens the git view and `o` the objective view (the obj mode). When a command asks for a decision, the input
switches to pick mode (labelled PICK): the input holds the question and the choices, `enter` picks and `esc` cancels, and the mode you were in comes back afterwards. A plain question
is Yes/No. Orca shows the document it asks about (a proposed plan, the doctor's report) in the
chat first and asks Approve/Decline; what came of it is the one line that
follows, or, for a decline that changes nothing, one dim `Declined: <title>` line.

**Worktrees as a first-class citizen.** The extension expects a bare-repo layout: `.bare/` holds
the repository and every worktree sits beside it. `/worktree init` gives a conventional
repository that layout in place (it moves `.git` to `.bare`, checks the branch out as a sibling
worktree, and offers to delete the old files), or clones a URL into it with
`/worktree init <url> [<path>]`. Every mutating step confirms first. Then `/worktree` picks a
worktree to switch to; `switch`, `default`, `add`, `remove`, and `merge` do what they say;
`/commit` commits everything pending, drafting the message with a subagent when none is given;
`pi --worktree <name>` starts in a worktree; and `:wt` is the modal alias. Outside the layout
every verb, and `/orca` and `/obj`, point at `/worktree init`.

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
stays with the model. While this session executes an Orca loop or run, it shows a short
indicator in its status color: `⠋ orca P3/6 review`, `⠋ orca run 2/4`, `! orca needs input`, or
`■ orca stopping`.

**Chat lines that say who spoke.** What a mode leaves in the chat leads with a solid chip in that
mode's color: `OBJECTIVE` on an objective's context lines, its tool calls, a plan put to you
or installed, a phase done or blocked, a run's end, and an archive; `ORCA` on the repository's
setup (the doctor's report and what came of it, a lock taken over); `GIT` on a
worktree added, removed, or merged, a commit, and a pull request opened or marked ready; `AGENTS`
when a subagent of this session that no workflow owns fails, unless its spawner reports the
failure itself: `/commit` and `/pr create` say a failed drafter once, in their own error, with
where its transcript is. A `✓`, `!`, or `✕` after the chip
gives the outcome. These lines are session entries, so they come back on `/resume` and never
reach the model; progress and replies to a query stay Pi's own transient lines.

**Orca**, the feature workflow, described next.

## Orca

Orca takes a feature from a one-line idea to a reviewed, integrated branch. Its unit of work
is the **objective**: a branch `feature/<slug>`, a worktree `orca-<slug>` beside yours, and
records that track the work as it goes (outcome, decisions, phases, report). Research, the
discussion and the phase plan are done once per objective; two executors then build the plan,
every child agent in a worktree of its own.

Two commands split the work: **`/orca` is about the repository, `/obj` is about an
objective.** `/orca` sets a repository up, checks it and configures it (`init`, `doctor`,
`config`); `/obj` creates, opens, plans, builds, inspects and archives objectives (`new`,
`open`, `plan`, `loop`, `run`, `stop`, `status`, `archive`). No verb belongs to both, and a verb
given to the wrong one gets the usual unknown-verb line. `:orca` and `:obj` are the modal
aliases. A bare `/orca` prints its verbs; a bare `/obj` prints the loaded objective's status, or
opens the picker when none is loaded (outside the TUI it prints the verbs), and `/obj help`
prints the verbs. A mistyped verb gets a one-line list of the verbs, and wrong arguments only
that verb's usage, as with `/worktree` and `/pr`.

The objective verbs:

- `/obj new [--base <ref>] <idea>` creates an objective: branch `feature/<slug>` from the base
  (the default worktree's branch unless named), worktree `orca-<slug>` provisioned in the
  background, and its records. It refuses a branch or worktree that already exists. Research
  runs once, in an isolated snapshot of the base, and the discussion follows in the main
  conversation, a few questions per round, writing as it goes: the outcome, requirements `R*`,
  non-goals, constraints `C*`, direction, and one decision `D*` per question raised (`open`) or
  settled (`decided`). No phases, interfaces or file ownership are written during the
  discussion. When you say go and no decision is open, it plans (below).
- `/obj open [<slug>]` loads an objective into this session (a picker without a slug) and
  prints its digest. Starting Pi in, or switching into, `orca-<slug>` loads it by itself. One
  objective is loaded per session: a pointer, not a claim, cleared by `/new`, `/resume`,
  `/fork`, `/reload`, or a switch elsewhere. Loading never authorizes planning or execution.
  Given a legacy run's id, it opens that run read-only (see [Legacy runs](#legacy-runs)).
- `/obj plan` (or saying go in the discussion) runs the planning gate. The planner explores a
  read-only snapshot of the objective branch and writes the whole plan: phases sized as one
  reviewable commit each, independent where possible, with dependencies (always pointing at
  earlier phases, so file order is a valid sequence), files, the requirements and decisions
  each realizes, and acceptance commands; plus the shared interfaces, constraints and direction
  restated for the code with citations, and final acceptance. A plan that fails validation
  goes back to the planner once. The plan review checks it against the objective, its
  decisions and the code; critical or high findings get one revision, which is final. You then
  approve the rendered plan, with the review's findings, in a dialog: approving installs it
  (`plan.json`, rendered as `phases.md`); declining keeps the proposal, and the objective lists
  as `planning` until you plan again. Approval is never automatic. Replanning copies done and
  active phases unchanged, rewrites a blocked phase as pending once its decision is decided,
  and never drops a phase whose work may remain. It refuses while a decision is open, a phase
  is active, or an executor holds the objective.
- `/obj loop [--until P<n>] [<instructions>]` builds the pending phases one after another in
  file order, inside the objective worktree, one commit per phase directly on `feature/<slug>`.
  Where a phase would stop (a disputed finding, a check failing again, repair rounds spent, a
  fix that belongs in the plan) you rule in a pick: one more repair round, decline the finding
  with a reason the next review weighs, commit anyway (the deliverable becomes unverified), or
  block (an open decision is written, the phase is `blocked`, the loop stops). Every ruling is
  recorded as a decision with its source (`P3 round 2 (dispute)`). It stops after `--until`'s
  phase, when a phase blocks, when none is left, or when you stop it; once the last phase is
  done it runs final acceptance. With instructions, the conversation first writes one ad-hoc
  phase (title, goal, 1–3 acceptance commands), validated against the plan, and runs it first
  without the planner. An interrupted phase stays `active` and resumes from its last completed
  step; a dirty tree an interrupted implementation left is revalidated rather than redone.
- `/obj run [P<n>…]` builds every pending phase that can run (or the named ones, whose
  dependencies must be done or named too) in parallel by dependency, after one Yes/No naming
  the phases, the concurrency and the models. It freezes its inputs when it starts (the
  objective, the decisions the phases cite, the plan's interfaces and final acceptance, the
  phases, and `.orca/checks.json` with its digest), so editing any of them never changes a
  running run. It cuts the integration branch `feature/<slug>-R<n>` from `feature/<slug>` and
  builds each phase in its own worktree `orca-<slug>-P<n>` on `feature/<slug>-P<n>`. The
  objective worktree stays idle and must be clean when the run starts. Nobody rules mid-run: a
  phase whose planner fails again after its replan, or whose review ends where the loop would
  ask you, becomes `blocked` on a new open decision once independent work is done. When the
  run drains, `feature/<slug>` is fast-forwarded from inside the objective worktree and
  provisioned again; delivered phases are `done` with their merge commit, the rest `pending`
  again, and the run's worktrees and branches are removed. Partial success lands what was
  delivered. A run interrupted with the session leaves its phases `active`, and the next
  `/obj run` resumes and drains it.
- `/obj stop` asks how to stop the loaded objective's loop or run: now, at the next checkpoint
  (a loop's phase stays active and the next `/obj loop` resumes it), or after the work in
  flight (the loop's current phase commits; a run starts no new phase). A run drains either
  way. In chat, "stop after P4" is the loop's `--until`.
- `/obj status` prints the loaded objective's digest: its state, each phase's live row, open
  decisions and the executor, without a model turn.
- `/obj archive` lands or sets aside the loaded objective, after a Yes/No naming what goes and
  what is kept, and unloads it. One that landed (every phase done, `feature/<slug>` merged into
  the trunk, nothing uncommitted) loses its worktree and branch. Any other is set aside: a dirty
  tree becomes one `wip:` commit, the tip is kept at `refs/orca/archive/<slug>`, then the
  worktree and branch go. It refuses while a loop, run or planning pass holds the objective,
  while an interrupted run's phases are active, and from inside the objective worktree.
  `/obj archive --undo [<slug>]` (a picker without a slug) recreates the branch from the kept
  tip, and the next `/obj open` adds the worktree back, provisioned.

The repository verbs:

- `/orca init` sets a repository up for Orca: it checks the layout (pointing at
  `/worktree init` outside it), shows the provisioning and checks state, and offers the
  doctor's deep pass, so a repository set up through it has both `.orca/setup` and
  `.orca/checks.json`. `/orca doctor` does the same diagnosis at any later time, and first
  offers to take over any lock an older Orca build left. See
  [Worktree provisioning and checks](#worktree-provisioning-and-checks).
- `/orca config` opens a tabbed menu (`tab` switches). General sets the default worktree, the
  same setting as `/worktree default`, whose branch new objectives start from. Models is a grid
  of model and thinking level per row (`←→` pick the column, `space` cycles), also settable as
  `/orca config <row>|all|default <provider/id> [<thinking>]`, which prints the resulting
  table. The rows: `research` (objective research), `spec` (the objective planner),
  `reconcile` (plan review, and a run's wave reconciliation), `plan` (a phase's planner),
  `implement`, `review` and `repair` (both executors), `verify` (final acceptance), and
  `doctor` (the setup agent). The table lives in `<root>/.orca/configs/orca.json`, shared by
  every worktree; a loop attempt or a run pins the models it started with.

**Objective states.** Derived from the records, never stored, taking the first that holds:
`archived` or `abandoned` (archived, landed or set aside); `active` (a phase is active: an
executor runs it, or it was interrupted); `planning` (a proposed plan awaits approval and no
decision is open); `blocked` (a phase waits on an open decision); `discussing` (a decision is
open, or there is no plan yet); `ready` (a phase is pending); `landed` (every phase done and
`feature/<slug>` merged into the trunk); `idle` (every phase done). One executor at a time:
while a loop or run holds an objective, its phases are `active` and `/obj loop`, `/obj run`
and `/obj plan` are refused for it.

**The conversation.** The discussion uses the objective tools, each naming the loaded objective's key:
`obj_research` (the one research pass), `obj_update` (read the digest or a section; write
the outcome, requirements, non-goals, constraints and direction), `obj_decide` (add or update
a decision), `obj_investigate` (a read-only research or audit agent at the branch tip),
`obj_context`, `obj_plan`, `obj_loop`, `obj_run` (`start` or `status`) and `obj_stop`.
It starts planning or execution only when you say go, never approves a plan in chat, and never
runs `/pr create` or `/obj archive`.

**Smaller scope, always.** Ambiguity resolves to the narrower reading that still meets every
requirement; a requirement is never dropped. The line is fixed in the planner's, implementer's,
repair's and reviewer's prompts, and the reviewer does not count that reading as a defect.
When the reading an implementer chose changes behavior, it is recorded as a decided decision
(`source: P3 (smaller scope)`), so it shows in the digest and can be overturned.

**How a phase is built.** Both executors run the same per-phase pipeline: the phase's planner
(skipped for an ad-hoc phase) plans against the code that already holds its dependencies; the
implementer writes the change; the controller runs the phase's acceptance plus every `phase`
check of `.orca/checks.json` on the staged tree; an independent reviewer judges the diff against
the phase's requirements, the plan's interfaces, the binding outcome, constraints and direction,
seeing the check results only as evidence; at most two repair rounds follow; and the commit is
of exactly the reviewed tree. The controller owns the gates. Only critical or high findings and
failing checks block, and a failing check reaches repair with its output. A repair may decline a
finding with its reason, which the next review weighs; a blocking finding whose fix belongs in
the plan or another phase stops the phase instead of spending a repair round. When a repair
leaves the tree unchanged and the review repeats a blocking finding, or a check fails again,
the phase stops rather than spend its remaining rounds on the same evidence. Open medium or low
findings get one repair round of their own; whatever survives is reported. In a run, phases are
planned in readiness waves: a wave is planned once everything it depends on is in the
integration branch, its plans are reconciled when it holds two or more phases (a conflict gets
one replan, and one that survives travels with the phase into its review), and at most the
run's concurrency of phases work at once. Publication into the integration branch is serialized
and verified: a candidate merge is checked in a detached worktree and only a clean, unoccupied
target is updated. Final acceptance (the `verify` row, every `final` check and the plan's final
acceptance) runs only when the executor leaves every phase done; a failure makes the deliverable
unverified, never discards it.

**Report and delivery.** Each objective keeps `report.md`, rewritten when a phase is done or
blocked and when a run drains: the deliverable `feature/<slug>`, `verified` or `unverified — P3
(<sha>) <why>` (it only ever goes down, after a commit anyway or a failed final acceptance); per
phase the executor (`loop` or `run R<n>`), commit, decisions, review rounds, repairs, declines,
unresolved findings, checks and usage; what is blocked and on which decision; and the follow-ups
`F1`, `F2`, …: open medium or low findings and findings whose fix belongs outside the phase,
numbered once and never reused. A decision that cites `F<n>` takes it off the list. `/pr create`
on an objective's branch drafts from its outcome, its decided decisions and `report.md`, and
refuses while a phase is pending, active or blocked (or no plan is installed). Merging and
`/obj archive` stay yours.

**Storage.** Everything lives under `<root>/.orca/pi/`, JSON records validated on every read,
with Markdown rendered from them on every write, for reading only:

```text
.orca/pi/objectives/<YYYYMMDD-HHMMSS>-<slug>/
├── objective.json   decisions.json   plan.json   report.json   journal.jsonl
├── objective.md     decisions.md     phases.md   report.md
├── plan/            proposed-<n>.json and review-<n>.json, one per planning pass
├── research.json    investigations/<n>.json
└── loop/            the loop's per-phase attempts (P<n>/<k>/) and final acceptance
.orca/pi/runs/<objective key>-R<n>/   a run's manifest, frozen snapshot, journal and report
```

A run's or a loop attempt's agents keep their transcripts and usage sidecars under its own
`agents/`; the objective's spend in the `o` view is every one of them.

**The `o` view** (the obj mode). A screen in place of the chat. With an objective loaded it shows it live: a
header (title, state, branch, spend, deliverable, executor, runs), one row per phase (`✓ done
<sha>`, `● implement · review r2 · run R1`, `◌ pending`, `✕ blocked on D7`), the open decisions,
and the agents of the running (or interrupted) loop or run. `i` focuses the phases. The view
never moves the session: it stays where Pi was opened, the agents run in the objective's
worktrees, and `/worktree switch` is the way into one. With no objective loaded it lists the
objectives grouped by state, archived ones counted, then the legacy runs; `enter` opens either (`/obj open`). `j`/`k` move the agent cursor and `enter`
opens that agent's transcript, which follows the cursor: a running agent streams live, drawn
like the chat, and one that has finished shows the tail of its `.txt`. `esc` pops back, then
leaves. `l`, `a`, and `c` send `/obj open`, `/obj archive`, and `/orca config`. Spend is in
the agents pane's `↑in ↓out $cost` form.

The footer says what an objective's executor in this session is doing: `⠋ orca P3/6 review`
for a loop, `⠋ orca run 2/4` for a run, `⠋ orca final acceptance`, `! orca needs input` while a
ruling waits, `■ orca stopping` once asked to stop. The chat gets an `OBJECTIVE` line for each phase
done or blocked, a run's fast-forward of the objective branch, and an installed plan.

**Prerequisites.** The bare layout. `/obj loop` and `/obj run` refuse without a valid
`.orca/checks.json` holding at least one `phase` check (run `/orca doctor`); `/obj new` and the
discussion work without it. Prefer dependency and output directories outside the tree: a check
that changes tracked files or leaves visible untracked files fails. Do not check out
`feature/<slug>-R<n>` or a phase's branch elsewhere while a run builds them. Each stage runs a
fresh Pi child with pinned models and a restricted tool set; that is not an operating-system
sandbox.

**Stopping and recovery.** An executor lives in the Pi session. While a loop or run executes,
switching worktree or session, forking, `/new`, and `/resume` are refused with a notice naming
the objective; wait for it or stop it with `/obj stop`. Reloading or quitting cannot be
refused: a loop stops now, a run stops without draining, and both leave their phases `active`
for the next `/obj loop` or `/obj run` to resume from their checkpoints. The executor holds the
objective's lock and touches it every two seconds. If Pi dies abruptly, every process it
started stops within 5 seconds, each running behind a gate that watches Pi's pipe; about 15
seconds after Pi's last sign of life, the phase row reads `● interrupted`, and the next start
takes the lock over. A journal line the crash cut short is ignored, and the next write moves its
bytes to a `*.torn-<time>` file beside the journal. A run that stopped on an inconsistency it
could not reconcile keeps its phases active, with the reason in its journal.

### Worktree provisioning and checks

`git worktree add` materializes tracked files only, so a new worktree has no dependencies and
none of the untracked `.env`s. Two files beside the bare repository close that gap; they are
shared with the Claude orca plugin, so one approved script and one secrets tree serve both
tools:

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
and `/worktree init`, an objective's worktree, every phase worktree, and each integration
candidate. Research, planning and investigation snapshots get the script but no secrets, and a
phase's review runs with its secret links stripped. Provisioning is advisory: a failure is a
warning, a `provision` event in the run's journal, and a `Provisioning:` line in the next
agent's prompt, never a failed phase. Research reports a readiness line saying whether the
script and `.orca/checks.json` are current, warning, and pointing at `/orca doctor`, when
either is absent, hand-written or invalid, or drifted from the sources it was derived from.

`/orca doctor` is the repository's setup agent. A read-only agent reads the repository's own
evidence (an existing setup script, the devcontainer, CI, lockfiles, package scripts, the
README), and the extension proves each candidate in a throwaway worktree at the trunk tip:
install, the repo's build or typecheck, and a clean-tree check, with at most two repair rounds.
Only a verified candidate is offered, as a diff against the installed script, and only your
approval writes `.orca/setup` with its provenance header. The doctor never writes into
`.orca/secrets/`; its report names the files the install expects.

The same pass derives the repository's checks, `<root>/.orca/checks.json`, also machine-local
and never committed: a list of `{ id, run, timeout, gate }` with the sources they came from
fingerprinted under `provenance`. Checks belong to the repository, not to an objective: `phase`
checks gate every phase (each review round and every publication), and `final` checks run only
in final acceptance. Fine-grained ids beat one aggregate: a failing check names itself in the
evidence repair gets. Each check is proven in the provisioned throwaway worktree: it must exit 0
on the trunk, finish within its timeout (seconds), run with stdin closed, and leave `git status`
and the tracked bytes untouched. One still failing after the repair rounds is left out and named
in the report. The approval shows both files, the checks as a diff against the installed ones,
and approves both or either on its own. A phase still carries its own acceptance commands.

### Legacy runs

Runs launched before objectives, by the interview, brief and launch dialog that `/obj new` has
replaced, stay under `<root>/.orca/pi/runs/` and listed in the `o` view under "Legacy runs":
readable, archivable, never resumed. Drain or finish an in-flight run before upgrading.
`/obj open <run id>` (or `enter` on its row) shows one read-only: its header, work items,
agents and transcripts, and `e` its recent events; `/obj archive` then hides it, after a
Yes/No, keeping its reports, journals and worktrees. A run whose records cannot be read is a
`✕` row naming the reason; remove its directory to drop it. `/pr create` on a legacy run's
branch still drafts from its report. Their states read as before: `⠋ running`, `! needs
input`, `? unobserved`, `■ interrupted`, `■ cancelling`, `✓ done`, `✕ blocked`, `✕ failed`.

## Themes

`themes/onedark.json` is Atom's One Dark in truecolor, for terminals that support it, and says
it is a dark theme. It tints message and tool boxes, draws tool output in a lighter gray than
comments (`#9da5b4`) so the output stays readable on its box, and draws `muted` text in
`#7f848e` rather than the comment gray so it still reads on a selected row. Select it with
`/settings` or `"theme": "onedark"` in `settings.json`.

It also defines `modeInsert`, `modeCmd`, `modeShell`, `modeGit`, `modeOrca` (the obj mode,
and the `OBJECTIVE` and `ORCA` chips), `modeAgents`, and `modePick`, keys beyond pi's own that
give each of this package's modes its own color: blue, red, yellow, orange, purple, pink, and
yellow; normal mode is green. The same keys color each
mode's chip in the chat, and `modeGit` colors every branch name, in the footer, the git view,
and the `o` view. It also defines `cmdlineCommand`, blue, the color the `:` line draws a
recognized command name in; under a theme without it the line falls back to pi's `accent`.

Under a theme without these keys, each mode falls back to a pi key picked for its hue in pi's
built-in themes: insert to `mdLink`, cmd to `error`, shell to `warning`, git to `syntaxString`,
obj to `customMessageLabel`, agents to `thinkingMedium`, and pick to `warning`.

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
