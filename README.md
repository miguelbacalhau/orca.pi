# orca.pi

A [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent) package: one extension,
entered through `src/index.ts`, plus `terminal` and `onedark` themes. There is no build step;
Pi loads the TypeScript directly.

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
`g` opens the git view and `o` the Orca run view. When a command asks for a decision, the input
switches to pick mode (labelled PICK): the input holds the question and the choices, Enter picks and Esc cancels, and the mode you were in comes back afterwards. Orca shows the
document it asks about (a launch brief, a breakdown, the doctor's report) in the chat first, and
records what you decided there too.

**Worktrees as a first-class citizen.** The extension expects a bare-repo layout: `.bare/` holds
the repository and every checkout is a worktree beside it. `/worktree init` gives a conventional
checkout that layout in place (it moves `.git` to `.bare`, checks the branch out as a sibling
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
checkout's status and as much of its log as fits on the right, with the mode box and the input
staying at the bottom. `w` focuses the worktree list; `j`/`k` move; Enter switches; `d` sets
default, `x` removes, `m` merges the selection into the active checkout; `a` adds, `c` commits,
`r` refreshes. With GitHub reachable a Pull requests box under the worktrees lists every open
pull request: its number, check verdict, review decision, and branch. The number is a link, so
clicking it opens the pull request; `tab` moves between the two lists, and Enter on a pull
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
until dismissed. Each spawn also leaves `<id>.txt` and `<id>.json` under `.pi/subagents/`.

**A status footer.** Directory, branch, session name, extension statuses, token totals, and
model and thinking level. On a narrow terminal the session name and token totals give way
first. While this session executes an Orca run, it shows a short indicator: `⠋ orca spec`,
`⠋ orca build 3/7`, `! orca needs you`, or `✕ orca cancelling`. Once a run pauses for you,
`! orca needs you` stays until it no longer waits or another run starts.

**Chat lines that say who spoke.** What a mode leaves in the chat leads with a solid chip in that
mode's color: `ORCA` on Orca's context lines, its tool calls, and a run's outcome; `GIT` on a
worktree added, removed, or merged, a commit, and a pull request opened or marked ready; `AGENTS`
when a subagent of this session that no workflow owns fails. A `✓`, `!`, or `✕` after the chip
gives the outcome. These lines are session entries, so they come back on `/resume` and never
reach the model; progress and replies to a query stay Pi's own transient lines.

**Orca**, the feature workflow, described next.

## Orca

`/orca` runs a feature from a one-line idea to a reviewed, integrated branch, with every child
agent in its own worktree. `:orca` is the modal alias; a bare `/orca` prints the verbs.

- `/orca new <description>` researches the idea in an isolated snapshot and interviews you in
  the main conversation: outcome, requirements, non-goals, direction, constraints, and how much
  doubt should stop the run. The interview ends in one launch dialog that binds the brief, base
  ref, per-stage models, reviewer, checks, and limits. Approving creates the run and starts
  execution right where the session is; declining creates nothing.
- `/orca list [<id>]` selects a run across the repository's worktrees and loads its context
  here, without starting anything or changing worktree. Selection is not execution ownership,
  and it lasts for this Pi session only: `/new`, `/resume`, `/fork`, `/reload`, a worktree
  switch, or quitting clears it, and `/orca list` selects again. An unfinished interview does
  not survive either; its saved revisions stay on disk and `/orca new` starts it over.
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
- `/orca status` prints the active run's phase, status, and pending blockers without a model
  turn.
- `/orca retry` opens a chat discussion of a specification or planning blocker. The assistant
  explains the problem, proposes corrections, and runs research or an audit when needed. An
  explicit instruction such as "use the recommended fix and retry" authorizes one revision.
  Implementation, integration, and verification failures are terminal.
- `/orca cancel` asks, after a confirmation, the run this session is executing (or, with none,
  the selected run) to stop at its next checkpoint; it can be continued later.
- `/orca archive` hides a drained run and clears selection, keeping its reports, journals, and
  worktrees. Completion never archives automatically.
- `/orca init` sets a repository up for Orca: it checks the layout (pointing at
  `/worktree init` outside it), shows the worktree provisioning state, and offers the doctor's
  deep pass. `/orca doctor` does the same diagnosis at any later time. See
  [Worktree provisioning](#worktree-provisioning).
- `/orca config` opens a tabbed menu (`tab` switches). General sets the default worktree, the
  same setting as `/worktree default`; new runs branch from its branch unless the interview
  is told otherwise. Models is a grid of model and thinking level per stage (`←→` pick the
  column, `space` cycles), also settable as
  `/orca config <stage>|doctor|all|default <provider/id> [<thinking>]`. The doctor row is not
  a run stage: it picks the model `/orca doctor` runs on. The table lives in
  `<root>/.orca/configs/orca.json`, shared by every worktree, and is only the interview's
  proposal: a run pins the models its launch dialog approved.

The `o` view is a screen in place of the chat showing the selected run live: header, work
items, and the agents taking the rest. `j`/`k` move the agent cursor and Enter opens that agent's
transcript, which follows the cursor: a running agent streams live, drawn like the chat, and
one that has finished shows the tail of its `.txt`. `e` opens the run's recent events; `esc`
pops back, then leaves. `i` focuses work items and Enter switches to an item's worktree, which is
refused while the run executes in this session; `l`, `a`, and `c` send
`/orca list`, `archive`, and `config`. The header carries the run's token and cost total and
each agent row its own. Without a selected run it lists the runs instead, `✕` rows included,
and it drops back to that list when the selected run is gone or turns unreadable.

**How a run executes.** The spec and its dependency-ordered work items are frozen before
implementation. An independent review checks the spec against the brief; blocking findings get
one automatic revision, which is final. Plans are reconciled only for conflicts between them: a
conflict gets one automatic replan, and one that survives travels with the item into its
implementation and review instead of stopping the run. The run pauses for you only when a
final spec revision is invalid or a planner fails or reports a blocker twice. Every item is
planned before any is built. A
completion-driven scheduler then runs each item on its own branch and worktree: implement, run
the project's checks, get an independent review, at most two repair rounds, and commit the exact
reviewed tree. Only critical or high findings and failing checks block an item; open medium or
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
launch dialog says whether the script is current, and warns when it is absent, hand-written, or
drifted from the lockfiles and manifests it was derived from.

`/orca doctor` derives the script. A read-only agent reads the repository's own evidence (an
existing setup script, the devcontainer, CI, lockfiles, the README), and the extension proves
each candidate in a throwaway worktree at the trunk tip: install, the repo's build or typecheck,
and a clean-tree check, with at most two repair rounds. Only a verified candidate is offered, as
a diff against the installed script, and only your approval writes `.orca/setup` with its
provenance header. The doctor never writes into `.orca/secrets/`; its report names the files the
install expects.

**Cancellation and recovery.** The controller lives in the Pi session. While a run executes,
switching worktree or session, forking, `/new`, and `/resume` are refused with a notice naming
the run; wait for it or stop it with `/orca cancel`. Reloading or quitting cannot be refused and
still cancels and drains owned work, and a drained interruption resumes from
its checkpoints through the conversation. Blockers on the spec or planning leave the run
awaiting resolution for `/orca retry`. If Pi dies abruptly, every process the run started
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

`themes/terminal.json` is a pass-through theme: every color is an ANSI slot or the terminal's
default, so Pi follows whatever palette the terminal is using. Select it with `/settings` or
`"theme": "terminal"` in `settings.json`. The tradeoff is that ANSI has no "slightly off the
background" shade, so message and tool boxes are not tinted; user messages are cyan instead,
and a tool failure rendered by the generic result renderer is distinguished only by its text.

`themes/onedark.json` is Atom's One Dark in truecolor, for terminals that support it. Unlike
`terminal`, it tints message and tool boxes. Select it with `"theme": "onedark"`.

Both themes also define `modeInsert`, `modeGit`, `modeOrca`, `modeAgents`, and `modePick`, keys
beyond pi's own that give each of this package's modes its own color: blue, orange, purple,
yellow, and yellow. No ANSI slot is orange, so `terminal`'s `modeGit` is the fixed 256-color
index 208, its only color that does not follow the terminal's palette. The same keys color each
mode's chip in the chat. Under a theme without these keys, each mode falls back to a pi key
picked for its hue in pi's built-in themes: insert to `mdLink`, git to `syntaxString`, orca to
`customMessageLabel`, and agents and pick to `warning`.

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
bun run demo:full # launch Pi with this checkout loaded as a package
```

`.pi/extensions` is a committed symlink to the repository root, so running `pi` here loads the
extension in place (approve the trust prompt, or pass `-a`). Edit a module and run `/reload` to
pick the change up. `demo/README.md` lists the per-module demo harnesses.

## Releasing

Push a `v*` tag: the release workflow creates a GitHub Release for it, which is the ref
`pi install git:github.com/miguelbacalhau/orca.pi@vX.Y.Z` resolves against.

MIT licensed — see `LICENSE`.
