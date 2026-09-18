# orca.pi

A [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent) package repository. It
ships one extension — the orca.pi extension, entered through the root `index.ts` — alongside the
`skills/`, `prompts/`, and `themes/` package directories, with the scaffolding (package manifest,
typecheck, lint/format, tests, CI, release) that keeps all of it typechecked, linted, and tested
with no build step.

## Install

```
pi install git:github.com/miguelbacalhau/orca.pi@v0.1.0
```

## The orca.pi extension

The extension is composed of core modules, one per subdirectory of `core/`:

- `core/subagents` — `spawnAgent()` for running child `pi` agents (plain or with a structured
  output schema), `withSpawnScope()` for attributing every spawn inside a function to an
  orchestrating run, and the `/agents` viewer command.
- `core/modal` — the modal editor substrate: takes over the editor slot with normal, insert, and
  cmd modes. Cmd mode is where commands run — pi's `/` commands and `!` bash lines as well as
  the `:` commands the registry holds — with a completion menu floating above the input; insert
  mode refuses `/` and `!` lines. The block caret blinks only in focused text-entry
  modes (insert and cmd); normal and navigation modes keep a steady block.
  Other modules add modes and commands through its `api.ts`; `registerSlashAlias()` there
  registers a `:` command that dispatches to a `/` command and survives the extension
  re-import a worktree switch causes.
- `core/command` — `defineCommand()`: a slash command built from a table of verbs, with
  dispatch, generated usage, a built-in `help` verb, and argument completion that follows pi's
  replacement contract. `/orca`, `/pr`, and `/worktree` are built on it. Pure library.
- `core/footer` — a single themed status line with directory, branch, session name,
  token totals, and model/thinking level. Narrow terminals shorten the path and hide
  secondary details. Context/compaction and cost/subscription indicators are omitted.
- `core/picker` — `pick()`, an interactive filterable single- or multi-select list. Pure library.
- `core/menu` — `openMenu()`, `getSetting()`, `storedSetting()`, and `setSetting()`: a persisted settings menu, per project or in a caller-chosen directory.
  Pure library.
- `core/state` — `defineStore()`, typed in-memory stores a module exports from its `api.ts` for
  other core modules to read, write, and subscribe to. Recreated at their initial value by every
  session replacement (`/reload`, `/new`, `/resume`, `/fork`, a worktree switch). Pure library.
- `core/worktree` — bare-repo worktrees as a first-class citizen: `/worktree` (picker, switch,
  default, add, remove, merge, init; `/worktree ` completes the verbs and then worktree names),
  `/commit`, the modal `:worktree` alias and its short form `:wt` (so `:wt init` works too),
  `pi --worktree <name>`, the `worktrees` store, and the `mergeWorktree()`, `commit()`,
  `addWorktree()`, `removeWorktree()`, `deleteBranch()`, and `isDirty()` primitives for
  orchestration code. `/worktree init` gives a repository the layout: run at the top level of a
  conventional checkout it moves `.git` to `.bare`, checks the branch out as `<root>/<slug>`
  with every untracked file (ignored ones included) moved in, makes it the default worktree,
  and then offers to delete the old checkout's files; run outside a repository with a URL
  (`/worktree init <url> [<path>]`) it clones into `<path>/.bare` with a worktree for the
  default branch. Every mutating step is a confirm, a failed step names the commands that
  reverse it, and both forms end by offering the switch into the new worktree. Outside the
  layout every other verb, and `/orca`, says to run it. The `inspectCheckout()`,
  `convertToBare()`, `leftovers()`, `cleanupConversion()`, and `cloneBare()` primitives back it.
- `core/github` — the active worktree's pull request, through `gh`: `/pr <verb>` (show, comments,
  checks, web, refresh, create, ready; a bare `/pr` prints the help), the modal `:pr` alias, the
  `github` cache store, and the `resolvePullRequest()`, `refreshIndex()`, `ensureDetail()`, and
  `unresolvedThreads()` primitives. Only `/pr create` opens a pull request: it drafts the title and
  body with the `agents/pr-drafter.ts` subagent before pushing, and `registerPullRequestContext()`
  lets a workflow hand that draft extra documents about the branch.
  A pull request is always resolved from the active worktree's branch, never from a stored pointer,
  and everything degrades to silence when `gh`, auth, or a GitHub `origin` is missing. Nothing here
  runs at startup.
- `core/workflow` — typed workflows: `declarePhase()`, `implementPhase()`, `defineWorkflow()`,
  and `runWorkflow()` for strictly typed, programmatic orchestration in TypeScript, with phase
  contracts validated at every boundary, a per-run journal and sidecar under `.pi/workflows/`,
  `batch()` for bounded fan-out inside a phase, and gates. Pure library and silent: a workflow
  runs because the user's own command or tool calls `runWorkflow`, and that caller owns the
  logging surface, since the runner never touches `ctx.ui`. Checkpointed `step()` calls support
  durable intent, explicit reconciliation, and resumptions sharing exclusive lineage ownership.
- `core/execution` — owned scopes, cancellation/drain, conservative durable locks, and gated
  POSIX subprocess registration. Pure library shared by workflows and integration.
- `core/scheduler` — `runGraph()`, validated dependency scheduling with bounded concurrency,
  failure propagation, typed events, and cancellation that drains started callbacks.
- `core/integration` — `integrate()`, isolated candidate verification and conditional publication
  to unoccupied branches, with durable intent, recoverable receipts, and separate cleanup results.
  Checked-out targets are refused. `bun run demo:execution` exercises all three primitives.

## Modes

Modal-editor modes live in [`modes/`](modes/README.md), one per subdirectory, as the layer
above workflows: a mode is a view entered from normal mode that draws a panel over core and
workflow primitives and owns no command, tool, or store of its own.

- `modes/git` — press `g` in normal mode for the worktree list, active checkout's status, and
  last ten commits in separate bordered sections above the input, which keeps its draft.
  A colored `*` marks the active worktree; worktree names and branches use distinct colors.
  The view opens without selection: `w` focuses Worktrees and selects the active checkout;
  `j`/`k` or arrows move, and Enter
  switches. `d` sets default, `x` removes, and `m` merges the selection into the active
  checkout. `a` adds, `c` commits, and `r` refreshes without needing a selection. Status
  and Log always describe the active checkout. `esc` clears Worktrees focus, then leaves
  git mode on a second press. Requires a bare-repo worktree layout.
  When `core/github` can reach GitHub, each worktree row ends with its pull request: a
  clickable number, the check verdict (or `↑n` while local commits are unpushed), and the
  review decision, as the width allows. `Tab` swaps the Log box for a full-width Pull request
  box with the selected worktree's unresolved review threads (the active checkout's when
  nothing is selected); `A` includes resolved and bot threads, `o` opens that pull request in
  the browser, and `p` refetches the index. Without GitHub the panel is exactly the one above.
- `modes/orca` — press `o` in normal mode for the selected Orca run: a Run header (title,
  short id, status, phase, cancellation, pending resolutions, target branch, base commit,
  base worktree, and the launch options and models), a Work items table (stage,
  dependencies, findings, blocker, worktree), and one full-width band that `Tab` cycles
  between the agents (running first, with elapsed time), the recent Orca events, and the
  selected agent's transcript tail. `j`/`k` or arrows move the agent cursor and Enter opens
  its transcript; `i` focuses Work items, where Enter switches to the item's worktree;
  `l` opens `/orca list`, `a` archives, `c` opens `/orca config`, and `r` reads everything again. `esc` clears focus,
  then leaves. The view follows the workflow's live progress while open, and an agent whose
  sidecar still says running is drawn as stale unless the run is owned and heartbeating.
  Without a selected run it lists the runs instead: `j`/`k` move and Enter selects one
  (`/orca list <id>`). Entered in a conventional checkout rather than the layout, it sends
  `/worktree init` and returns to normal, so that verb's confirm is the offer to convert and
  declining leaves the checkout untouched; outside a repository it reports the reason instead.
  Cancellation stays with the `orca_run` tool in the conversation.

Application workflows live in [`workflows/`](workflows/README.md). The
[`Orca` workflow](workflows/orca/README.md) registers `/orca` — with the verbs `new`,
`list`, `status`, `retry`, and `archive`, and `:orca` as its modal alias — for research,
interviewing, execution, review, integration, and recovery. Its reusable subagents
live in [`agents/`](agents/README.md), one definition per file, and can be spawned by other callers.

The root `index.ts` is the extension's only entry. It imports the wiring function of every core
module that registers something with Pi (`core/<name>/index.ts`, a default export
`(pi: ExtensionAPI) => void`) and calls each one explicitly, in a fixed order: `subagents` first,
then `worktree`, `github`, `footer`, the Orca workflow, the `git` and `orca` modes, and `modal`
last. There is
no runtime discovery of `core/*`, `workflows/*`, or `modes/*`. Pure library modules have no `index.ts`
and appear nowhere in the entry. Apart from those wiring imports in the root entry, every module —
library or not — is reached from outside itself only through its `core/<name>/api.ts`, imported by
relative path with an explicit `.ts` extension (`../<name>/api.ts` from inside `core/`); a module's
own tests are inside the boundary and import its internals directly.

Tests live under `tests/`, mirroring the source tree: `tests/core/<name>/*.test.ts` for a core
module, `tests/workflows/<name>/*.test.ts` for an application workflow,
`tests/modes/<name>/*.test.ts` for a mode, `tests/demo/<name>/index.test.ts` for a demo harness,
and `tests/index.test.ts` pinning the wiring order.

## Adding a core module

- A module that registers commands, tools, or handlers with Pi: create `core/<name>/` with an
  `api.ts` and an `index.ts` default-exporting `(pi: ExtensionAPI) => void`, then add one
  import-and-call line to the root `index.ts` — before `wireModal(pi)`, per the ordering rule in
  `AGENTS.md` — and extend `tests/index.test.ts`'s expected call log. Nothing else changes.
- A pure library module: create `core/<name>/` with an `api.ts` and no `index.ts`. The root entry
  is not touched at all.
- A mode: create `modes/<name>/` with an `index.ts` default-exporting `(pi: ExtensionAPI) => void`
  that registers the mode inside `session_start` through `core/modal/api.ts`, then add one
  import-and-call line to the root `index.ts` after the last workflow and before `wireModal(pi)`,
  and extend `tests/index.test.ts`'s expected call log. No `api.ts` unless something outside the
  mode consumes one.

Either way the module is typechecked, linted, and test-collected with zero edits to
`package.json`, `tsconfig.json`, `biome.json`, `vitest.config.ts`, or any workflow file. The same
holds for `skills/`, `prompts/`, and `themes/` — each directory's `README.md` states what belongs
in it.

## Local development

```
bun install
bun run ci      # typecheck + lint + test
bun run demo    # launch Pi with the picker demo harness loaded
bun run demo:full # launch the actual orca.pi extension
```

`demo:full` loads this checkout as a Pi package (`-e .`), including its root `index.ts`
extension and packaged skills, with fullscreen mode, normal sessions, and model access
enabled. It includes the modal editor, `/agents`, `/worktree`, `/commit`, `/pr`, and the Orca
commands, plus the git view on `g` and the Orca run view on `o` from normal mode. A bare
`/orca` prints the verbs and
`/orca ` (or `:orca `) completes them. Start with
`/orca new <description>`: research and interviewing happen in the main conversation.
Preparation remains internal until one final launch approval creates an approved
brief and run, activates it, and starts execution. There is no approve-and-queue path.
Once the run's base worktree is created, the session moves there automatically and
the approved run continues from its saved checkpoint before any child agent starts.
Use `/orca list` to select any non-archived run across the repository's worktrees
(`/orca list <id>` skips the picker); selection switches the session to the run's
retained base worktree and loads its context without starting execution. `/orca status` reports the active run's phase,
status, and pending blockers without a model turn. `/orca retry` discusses supported spec or
planning blockers in normal chat, explains solutions, and runs research or an audit
when needed. An explicit instruction to apply a correction resumes the same run.
Normal drained interruptions can continue through the conversation; terminal implementation/integration/verification retries
are unsupported. `/orca archive` hides a drained run and clears selection while
retaining its evidence. Completion does not archive automatically.

Selection is scoped to the Pi session and repository; it is independent of execution
ownership. Starting new preparation leaves existing work running. Reload, resume,
fork and worktree changes restore and validate selection and interview context, but
session replacement cancels and drains owned execution. Unresolved owners require
manual recovery. See the workflow README for full recovery and archive behavior.

This repository commits `.pi/extensions` as a relative symlink to `..` (the repository root), so
running `pi` at the repository root loads the repository's own extension in place: Pi reads the
root `package.json` manifest through the symlink and loads the root `index.ts` as exactly one
extension (approve the project trust prompt, or pass `-a`, so Pi loads project-local resources).
Edit a core module and run `/reload` inside Pi to pick the change up without restarting.

Demo harnesses live under `demo/`, outside the extension, and are loaded explicitly by the
`demo:<name>` scripts; see `demo/README.md`.

## Releasing

Push a `v*` tag: the release workflow creates a GitHub Release for it, which is the ref that
`pi install git:github.com/miguelbacalhau/orca.pi@vX.Y.Z` resolves against.

MIT licensed — see `LICENSE`.
