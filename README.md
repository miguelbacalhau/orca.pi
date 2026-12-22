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
with you and plans it as phases. It builds them in the objective worktree, checks the staged
changes and gets an independent review.

```text
/worktree init [<url> [<path>]]   # adopt the bare-repo layout (once per repository)
/orca init                        # set the repository up: provisioning script and checks
/obj new <idea>                   # go into a session of its own that researches and discusses it
/obj open [<slug>]                # go into an objective's session; ctrl+r goes back out
/obj interview [<section>]        # walk the spec with you, section by section
/obj plan                         # propose a reviewed phase plan for you to approve
/obj loop [--until P<n>]          # build pending phases one by one, one commit each
/obj sync [<slug>]                # merge what landed on the trunk into the objective's branch
/obj status | stop | archive      # inspect, stop, or retire an objective
/pr create                        # open a pull request drafted from the objective's report
/discuss [off]                    # talk ideas through with every change refused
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
| **git** | With worktree support; 2.38 or later for `/obj sync`. Worktree commands and Orca expect the bare-repo layout that `/worktree init` sets up. |
| **gh** | Optional. Authenticated, with a GitHub `origin`, it enables `/pr` and the pull-request lists. Without it those features stay silent. |
| **Models** | Access to the models Orca's stages use; `/orca config` picks them per stage. |
| **Claude Code** | Optional. `claude` 2.1.327 or later on `PATH`, signed in, lets a row run on Claude Code, and Pi's own session too. See [Harnesses](#harnesses) and [Claude Code as the session's model](#claude-code-as-the-sessions-model). |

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
   the worktree, and the records, and takes you into the objective's own session, which researches
   the code and starts the discussion. `ctrl+r` goes back to where you were.
5. **Plan and build.** Say go or run `/obj plan`. Review the proposal and choose **Approve
   and build** to start immediately, or **Save plan** and run `/obj loop` later.
6. **Watch.** Press `o` for all objectives: who needs you, what is building, and each one's
   progress, open decisions and agent transcripts.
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

From normal mode, `g` opens the git view, `a` the live agents, and `o` the objectives (the
obj mode).

When a command asks for a decision, the input switches to pick mode (labelled PICK). The input
holds the question and the choices; `enter` picks and `esc` cancels. Afterwards, the mode you
were in comes back. A plain question is Yes/No. When Orca asks about a document (a proposed
plan, the doctor's report), it first shows the document in the chat, then asks
Approve/Decline. What came of it is the one line that follows. A decline that changes nothing
leaves one dim `Declined: <title>` line.

In a Pi run by another program (`pi --mode rpc`), the same questions reach that program as Pi's
own dialogs, with the document in the question and the default choice first. What those dialogs
cannot carry (the kind of question, its objective, the descriptions, the default, and that it was
withdrawn) goes beside them, as [`src/core/questions/api.ts`](src/core/questions/api.ts)
describes. A command that needs a picker or a menu, such as a bare `/obj open`, says in one line
what to type instead.

### Worktrees as a first-class citizen

The extension expects a bare-repo layout: `.bare/` holds the repository and every worktree sits
beside it.

- `/worktree init` gives a conventional repository that layout in place. It moves `.git` to
  `.bare`, checks the branch out as a sibling worktree, and offers to delete the old files.
  `/worktree init <url> [<path>]` clones a URL into the layout instead. Every mutating step
  confirms first.
- `/worktree` picks a worktree to switch to. `switch`, `default`, `add`, `remove`, and `merge`
  do what they say. `:wt` is the modal alias. `remove` refuses the worktree of an objective
  another session owns, or that a loop, a spike, planning or provisioning works on.
- `/commit` commits everything pending. When no message is given, a subagent drafts it.
- `pi --worktree <name>` starts in a worktree.

Outside the layout, every verb, and `/orca` and `/obj`, point at `/worktree init`.

### Pull requests through `gh`

`/pr show`, `comments`, `checks`, `web`, `refresh`, `create`, and `ready` act on the active
worktree's pull request; `:pr` is the alias. Only `/pr create` opens one, drafting its title and
body with a subagent. Everything degrades to silence when `gh`, auth, or a GitHub `origin` is
missing.

### Discuss mode

`/discuss` (`:discuss`) lets you talk ideas and problems through with nothing changing under
you. `/discuss off` ends it. The footer says `◆ discussing` for as long as it is on.

- The model can read and search files and, inside an objective, read its records and ask you
  a closed question. Every other tool is refused, whichever extension or MCP server it comes
  from, and hidden from the model. When the mode ends, the tools are as they were before.
- `!` and `!!` lines are refused, and so is every command here that changes something:
  `/commit`, and the verbs of `/worktree`, `/pr`, `/orca` and `/obj` that do. The ones that only
  show, open or switch still work, and so does `/obj stop`. Another extension's own commands are
  not covered, nor is a command still running when you `/reload`: it goes on.
- Entering it stops a turn in progress and waits for its tool calls to end. While a command that
  changes something is still running, such as `/obj plan` or `/pr create`, it does not turn on
  and names the command. A loop already building goes on, and its questions come to you instead of
  the conversation; running spikes go on too.
- `/obj draft` keeps what came out of it: it drafts the idea of a new objective, or edits to the
  spec of the one you are in, and writes them only once you approve what it shows.
- It belongs to the Pi session. `/reload`, `/resume`, `/fork` and a worktree switch keep it; a new
  session starts without it. A session that is not saved yet cannot be forked while it is on.
  Resuming right after `/discuss off` restores the earlier tools over a `--tools +name,-name` option.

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
dismissed. A pane's title ends with the agent's tokens, `↑12.3k ↓4.5k`: fresh input (cache
reads and writes left out) and output. Each spawn also leaves an `<id>.jsonl` recording: one
line per event of the session, from its `session.start` to its `session.end`. Tokens are
recorded, never a cost. The interactive session records itself the same way, one recording per
session instance, holding only what happens while that instance runs.

Every recording of a repository goes to one directory, `<git-common-dir>/orca/logs/`: `.git`
in an ordinary clone, `.bare` in the bare layout. Linked worktrees share it, and no checkout
ever holds a log, so `/commit` cannot pick one up. Outside Git, and for a checkout whose git
directory is kept apart from `.git` (`git init --separate-git-dir`, where Git cannot tell a
linked worktree where the main checkout is), the directory is `~/.orca/logs/<hash>/` instead. Directories are private to you (`0700`), files `0600`.
Objectives and workflow journals refer to a recording by its session id.

### A status footer

From left to right the footer shows:

- the directory and the branch (in git's color)
- the session name and the extension statuses
- the session's token totals as Pi shows them (`↑` input, `↓` output, `R`/`W` cache reads and
  writes, as in `950`, `38.2k`, `1.2M`)
- the context window's share in use, the model, and the thinking level

The share turns yellow above 70% and red above 90%, as in Pi's own footer. On a narrow terminal
the session name gives way first, then the token totals. The share stays with
the model.

When an objective you are not in asks you something, the footer names it:
`! add-rate-limiting needs you`.

While this session executes an Orca loop, the footer also shows a short indicator in its
status color: `⠋ orca P3/6 review`, `! orca needs you`, or
`■ orca stopping`.

### Chat lines that say who spoke

What a mode leaves in the chat starts with a solid chip in that mode's color:

- `OBJECTIVE` on an objective's context lines and its tool calls, a plan put to you or
  installed, a phase done or blocked, a loop's end, and an archive.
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

Two commands split the work: **`/orca` is about the repository, `/obj` is about an objective.**

- `/orca` sets a repository up, checks it and configures it: `init`, `doctor`, `config`.
- `/obj` creates, drafts, opens, interviews, plans, builds, syncs, inspects and archives objectives: `new`,
  `draft`, `open`, `close`, `interview`, `plan`, `loop`, `sync`, `stop`, `spike`, `status`, `archive`.

No verb belongs to both, and a verb given to the wrong one gets the usual unknown-verb line.
`:orca` and `:obj` are the modal aliases.

- A bare `/orca` prints its verbs.
- A bare `/obj` prints the objective's status inside one. In the hub it opens the
  picker; outside the TUI it prints the verbs. `/obj help` prints the verbs.
- A mistyped verb gets a one-line list of the verbs. Wrong arguments get only that verb's
  usage, as with `/worktree` and `/pr`.

### Going in and out of an objective

The Pi you start is the hub: a conversation of its own, tied to no objective. Each objective has
its own session, a Pi in the background in the objective's worktree. `/obj new <idea>` and
`/obj open [<slug>]` go into it, starting it when it does not run, and its conversation takes the
place of the chat. The first row says which objective it is, what it does (needs you, building, working, waits for a prompt),
and the way out: **`ctrl+r`** in any mode, or **`:hub`**. Going out stops nothing and answers
nothing. [`o`](#the-o-view) or `:obj open <slug>` goes straight from one objective to another.

Inside, the input talks to the objective and to nothing else:

| You type | It goes to |
|---|---|
| a prompt | the objective; while it runs, it steers it |
| `alt+enter`, `alt+up` | the objective: a follow-up, and what is queued back into the input |
| `esc` in normal mode, or `:abort` | the objective: interrupts it, and puts what was queued back into the input |
| `/obj …`, `/discuss`, `/commit`, `/pr`, skills, prompt templates | the objective |
| `/compact`, `/model <provider>/<id>`, the keys for the next model and thinking level, copying the last reply | the objective |
| `!command`, `!!command` | a shell in the objective's worktree |
| `@file`, a pasted image, the external editor | the draft you are in; files are those of the worktree |
| `/obj open`, `/obj new`, `/obj close`, `/obj archive`, `/obj sync <slug>`, `/reload` | the hub, which does them from where you are; its model hears nothing of it |
| `:quit`, `ctrl+d`, `ctrl+c` twice | Pi itself |
| `o` | the list of [all objectives](#the-o-view) |
| `/orca`, `/worktree`, the `g` and `a` modes, Pi's other commands and pickers | refused with a line: go out first |

- Each conversation keeps its own draft, input history and scroll position. A paste, an external
  editor or a command that is slow goes where you started it, also when you have moved on.
- The footer says what the objective's session has to say, such as discuss mode, not the hub.
- A question of the objective you are in comes up in the input, as in any Pi. It
  takes no key until you have paused: what you type meanwhile goes on into the draft. Those
  of other objectives wait for you, named in the footer. While one is on screen it has the keys:
  `ctrl+r` leaves it open and goes out, and `o` works from there. What the hub asks meanwhile waits until
  you are out, and the first row says so; what it reports is shown inside too, as `Hub: …`.
- When a session ends or crashes, its conversation stays on screen with the reason, and
  `:obj open <slug>` starts it again. Nothing restarts by itself. After a crash the objective can
  be opened again only after about 15 seconds, and the screen says so.
- `/reload` comes back to the same objective, its session still running. Drafts and input history
  are kept, and the scroll position is not. Pi reloads only while the hub is idle and nothing
  you paste into an objective is still on its way.
- Quitting ends every session. While a build runs in any of them, Pi asks once, naming it. It
  cannot ask when it is ended by a signal or by another extension.
- `/obj open` hosts no session when Pi runs an Orca that lies in a worktree of the same
  repository, whose code an objective may change. Start Pi with another Orca, or work in the
  worktree itself: `cd orca-<slug> && pi` loads the objective as its own conversation.

### Managing objectives by chatting in the hub

You can also stay in the hub and tell its model what you want:

- **Ask where things stand.** It reads every objective, and of one its spec, plan, decisions, report,
  last answer and what it waits for. Reading starts nothing.
- **Have an objective created** from what you discussed. It writes down what was settled, and the
  objective's session starts with the research. You stay where you are.
- **Pass something on** to an objective, whose session starts when it does not run (when its
  worktree is missing, `/obj open` adds it back first). The message
  arrives as the hub's, not as yours, and waits until the session is done with what it does. One still
  waiting when Pi quits is lost.
- **Have an approved plan built.** It starts at once, without asking back, and only when you asked
  for it in the hub.
- **Have a build stop** after its current phase.

What is yours stays yours: approving a plan, answering an objective's questions, cancelling,
publishing and archiving. The hub says what waits and how to go in. It hears of what it asked for
(a question, the end of a build) with your next message, and never starts to talk by itself.

For small work that needs no objective the hub has Pi's normal tools. Its `edit` and `write` are
refused in the worktree of an objective and in Orca's records; `bash` is only told to keep out. In
discuss mode the hub's model can only read objectives. All of this is there only in a Pi with a
terminal that can host sessions and was not started in an objective's worktree.

### Objective verbs

- `/obj new [--base <ref>] <idea>` creates an objective: the branch `feature/<slug>` from the
  base (the default worktree's branch unless you name one), the worktree `orca-<slug>`
  provisioned in the background, and its records. Then it goes into the objective's session,
  which starts with the research. It refuses a branch or worktree that already exists.
  - Research runs once, in an isolated snapshot of the base.
  - Your idea is kept as you typed it, in `objective.md`. The discussion never rewrites it.
  - The discussion follows in the objective's conversation, a few questions per round. It writes the
    spec as it goes, rendered in `spec.md`: the outcome, requirements `R*`, non-goals,
    constraints `C*` and the design, a list of points `G*` with a title and a text each. It
    also writes one decision `D*` per question, either raised (`open`) or settled
    (`decided`). No phases, interfaces or file ownership are written during the discussion.
  - A removed design point's id is never given again.
  - When you say go and no decision is open, it plans (below), or builds when an installed
    plan still has phases to build.
- `/obj draft` writes up the conversation so far. Inside an objective it drafts edits to the
  spec and shows each entry added, changed, removed or reordered; in the hub it drafts the idea of a new
  objective. Nothing is written until you confirm, and edits are refused if the objective changed
  since they were drafted. It works in [discuss mode](#discuss-mode).
- `/obj open [<slug>]` [goes into an objective](#going-in-and-out-of-an-objective). Without a
  slug it opens a picker. One that another Pi owns is not gone into: the refusal names the owner.
  - Starting Pi in `orca-<slug>`, or switching into it, loads the objective into that session
    instead. `/new`, `/resume`, `/fork`, `/reload`, or a switch elsewhere unloads it.
  - The session that has an objective loaded owns it, and keeps it while its loop or a spike
    still runs there. A second session can load the same objective to read it: the digest, the
    records and the `o` view. Whatever changes it is refused, naming the owner. Once the owner
    has ended, the next change or `/obj open` in the second session takes it.
  - Opening never authorizes planning or execution.
- `/obj close [<slug>]` stops the background session of the objective you are in, or of the one you name.
  When that would stop a build, a spike or a turn at work, it says so and asks first, and again
  if something else began before you answered. The conversation
  and the records stay, `/obj open` starts the session again, and `/obj loop` goes on with the build.
- `/obj interview [<section>]` starts a walk through the spec in the conversation, one
  section at a time, each answer written at once as a spec edit or a decision. A choice
  between known options comes as a pick; open questions come two or three a round at most.
  - A section is `outcome`, `requirements`, `non-goals`, `constraints`, `design` or
    `decisions`, or one design point's id (`G2`). Without one it walks the whole spec.
  - It starts from the spec as it stands, your idea, the open and settled decisions and the
    phases an edit could still disturb.
  - It is refused for an archived objective, while a phase is active, while a loop runs, and
    before the objective has an outcome.
- `/obj plan`, or saying go in the discussion, runs the planning gate.
  - The planner explores a read-only snapshot of the objective branch and writes the whole
    plan. Each phase is sized as one reviewable commit and is independent where possible.
  - Each phase lists its dependencies, which always point at earlier phases, so file order is a
    valid sequence. It also lists its files, the requirements, decisions and design points
    it realizes, and its acceptance commands.
  - A design point binds the phases that cite it, and only those: their implementer and
    reviewer get its text. The approval lists the points no phase cites.
  - The plan also restates the shared interfaces, constraints and direction for the code, with
    citations to constraints and decisions, and gives the final acceptance.
  - A plan that fails validation goes back to the planner once.
  - The plan review checks the plan against the objective, its decisions and the code. Critical
    or high findings get one revision, which is final.
  - **Approve and build** records approval and starts one loop against the reviewed branch
    tip, plan, requirements, decisions and checks. **Save plan** installs the plan without
    starting a build. **Request changes** records feedback. **Later** keeps the proposal.
    Reopening an unchanged proposal reuses its review. Chat alone cannot approve a plan.
  - Replanning retains completed work. Planning waits for active phases and for open
    decisions, other than one a blocked phase waits on, and needs a written outcome and at
    least one requirement.
  - The plan records each cited design point as it read when the plan was installed. A
    pending phase whose points changed or were removed since does not start until you
    replan, and the digest says so (`G2 changed under P2: replan`).
- `/obj loop [--until P<n>] [<instructions>]` builds one phase at a time in the objective
  worktree. Use `--until` to stop after a specific phase. Run the loop again to resume it.
  - Give instructions to add a small ad hoc phase to an installed plan, ahead of the pending
    phases. The loop then builds that one phase and stops, leaving the planned phases pending, unless `--until` names a later phase. An ad
    hoc phase is refused while a phase is active: resume that one first.
- `/obj sync [<slug>]` merges the trunk, the ref the objective started from, into the branch of
  the objective you are in, or of the one you name, so that the rest is built and accepted against
  what has landed since.
  - It makes one merge commit in the objective's worktree. Nothing is rebased or pushed, the
    trunk is only read, and nothing is fetched: the ref counts as it is in this repository, so
    update it first if it is behind its remote.
  - Then it runs the phase checks. The merge is kept when one fails: the checks up to it are run
    on the trunk alone too, and `/obj status` and the `o` view name it and say whether it fails
    there, when what comes before it works there. No
    baseline entry is added. The next phase meets the same check, and final acceptance can turn it
    into a fix phase.
  - Final acceptance is pending again, so what was verified before is not published as ready.
  - Files in conflict are named and nothing is changed. Run `git merge` in the worktree yourself,
    commit, and `/obj sync` records that merge and checks it. It also refuses, and names them, when
    the merge would write over ignored files of the worktree.
  - It works between phases only: not while a phase is active, a loop, a planning pass or a spike
    runs, with uncommitted changes, in discuss mode, or while another session owns the objective.
    A blocked phase begun before it needs `/obj plan`. No spike starts while it runs.
  - `/obj stop` ends its checks, and the next `/obj sync` runs them again. One that was cut short
    is finished by the next, and no build starts before that. When Pi died as git wrote the files,
    the next one asks you to discard them first.
- `/obj stop` offers immediate cancellation, stopping at a checkpoint or finishing the
  current phase. A stopped loop never restarts by itself.
- `/obj spike stop <S<n>>` stops a spike this session runs. It is recorded as abandoned, its
  scratch worktree is removed, and the conversation is told its question is still open. Only
  you can stop a spike; the conversation cannot.
- `/obj status [<slug>]` prints the digest of the objective you are in, or of the one you name: its state, each phase's live row, open
  decisions and the executor, without a model turn.
- `/obj archive [<slug>]` lands or sets aside the objective you are in, or the
  one you name, and ends its session, but never a build: stop that first. It first asks a
  Yes/No naming what goes and what is kept.
  - An objective that landed loses its worktree and branch. Landed means every phase is done,
    `feature/<slug>` is merged into the trunk, and nothing is uncommitted.
  - Any other objective is set aside: a dirty tree becomes one `wip:` commit, the tip is kept
    at `refs/orca/archive/<slug>`, then the worktree and branch go.
  - It refuses while another session owns the objective, while a loop or planning pass holds it,
    while another session runs one of its spikes, and from inside the objective worktree. This
    session's spikes are stopped once you confirm, and what interrupted spikes left behind is removed.
  - `/obj archive --undo [<slug>]` recreates the branch from the kept tip; without a slug it
    opens a picker. The next `/obj open` adds the worktree back, provisioned.

`new`, `draft`, `open`, `close`, `sync <slug>`, `status <slug>` and `archive` work from the hub. `interview`, `plan`, `loop`,
`stop` and `spike` are said to the objective itself: go in first, or
[ask the hub](#managing-objectives-by-chatting-in-the-hub) to build or stop.

### Repository verbs

- `/orca init` sets a repository up for Orca.
  - It checks the layout, pointing at `/worktree init` outside it.
  - It shows the provisioning and checks state.
  - It offers the doctor's deep pass, so a repository set up through it has both `.orca/setup`
    and `.orca/checks.json`.

  `/orca doctor` repeats the diagnosis. See
  [Worktree provisioning and checks](#worktree-provisioning-and-checks).
- `/orca config` opens the configuration menu.
  - General sets the default worktree, the same setting as `/worktree default`, and **Checks at
    once**: how many objectives may run [the repository's checks](#checks-of-parallel-builds)
    together. It is 1 unless you raise it.
  - Models is a grid of harness, model and thinking level per row: `←→` pick the column and
    `space` cycles. The harness column offers the registered subagent harnesses, `pi` and
    `claude` (see [Harnesses](#harnesses)). A row's model and thinking cells offer what its
    harness does, and a cell
    its new harness does not offer is reset when the harness changes. You can also set a row
    with `/orca config <row>|all|default [<harness>] [<model> [<thinking>]]`, which checks
    every row it would write before saving any and prints the resulting table.
  - The default row is pi on the session's model and thinking level until you set it. Every
    other row inherits the default row cell by cell. Only a pi row takes the session's model:
    a row on another harness that pins no model runs on that harness's own default. When the
    session itself is [on Claude Code](#claude-code-as-the-sessions-model), a pi row that
    takes its model runs on the `claude` harness with that same model.

  The rows:

  | Row | Used by |
  |---|---|
  | `research` | objective research |
  | `spec` | the objective planner |
  | `reconcile` | plan review |
  | `implement`, `review` | phase work: the implementer, which also fixes what its reviews find, and the reviewer |
  | `verify` | final acceptance |
  | `doctor` | the setup agent |
  | `spike` | a spike's experiment |

  The table lives in `<root>/.orca/configs/orca.json`, shared by every worktree. `/commit` and
  `/pr create` draft on the default row.

  Each loop attempt freezes the rows it can use when it starts: a phase its `implement` and
  `review` rows, final acceptance its `verify` and `review` rows. An interrupted
  attempt resumes on what it froze. Every new attempt, a retry and a fix phase included,
  reads the table as it is then, and is checked before its phase becomes active: a pi row
  needs its model and key, a row on another harness only that the harness can be launched.

### Harnesses

A row runs on pi or on Claude Code. Pi stays the interactive session either way; the harness
only decides what runs a stage's subagent. Which model answers in the session itself is
[another matter](#claude-code-as-the-sessions-model).

A `claude` row needs two things, and Orca checks them before an attempt starts and names the
one that is missing:

- `claude` on `PATH`, version 2.1.327 or later.
- A signed-in Claude Code. Orca never inspects or selects credentials: the environment passes
  through, and a login problem comes back as the stage's error.

What a Claude Code stage sees:

- **The repository's setup, not yours.** It loads the worktree's `.claude/settings.json`,
  `.claude/skills` and project commands, and none of your user settings, user skills, user MCP
  servers, synced claude.ai skills or auto memory.
- **Project instructions, always.** Orca hands the stage each `CLAUDE.md` from the worktree's
  top level down to its directory, or the `AGENTS.md` where a directory has no `CLAUDE.md`,
  and keeps Claude Code from loading its own copy. A stage reads the same instructions
  whether or not you ever trusted the workspace in Claude Code, and reads them once. Orca
  never reads or writes that trust. In a workspace you have not trusted, Claude Code ignores
  the project's `permissions.allow` and says so in the transcript; the project's hooks still
  run.
- **Only the tools its stage grants.** Reading stages get Read, Grep and Glob. Stages that
  write also get Bash, Edit and Write. Every other call is denied, and a stage whose Claude
  Code reports a different tool set fails instead of running.
- **MCP servers only where it may write.** A writing stage gets the servers of the worktree's
  `.mcp.json`, with `${VAR}` references expanded from the environment. A reading stage gets
  none, whatever the project's settings allow.

Thinking `off` disables thinking, `minimal` and `low` run at low effort, and the other levels
map by name. `off` was run once against each offered model (Opus 5.5, Sonnet 5.5, Haiku 5.5
and Fable 5.2 on Claude Code 2.1.347, Opus 5.6 and Sonnet 5.6 on 2.1.355): each accepted it,
answered, and returned no thinking. What a model does without showing it cannot be seen from
outside. The implementer's fix turns continue its one Claude Code session.

A stage whose `CLAUDE.md`, `AGENTS.md` or `.mcp.json` is not a regular file inside its
worktree, such as a link that leads out of it, is not read: the instructions fail the launch,
and the servers are left out with a notice.

### Claude Code as the session's model

Experimental, and off unless Pi starts with `ORCA_CLAUDE_PROVIDER=1`:

```sh
ORCA_CLAUDE_PROVIDER=1 pi --provider claude-code --model claude-opus-5-6
```

`/model` then offers Claude Code's models under the provider `claude-code`, and you can switch
to and from them in the middle of a session. Pi stays in charge: it keeps the conversation,
runs every tool, compacts and forks, while your own signed-in `claude` only answers. It needs
the same two things as a `claude` row, and loads none of your Claude Code settings, tools,
memory or MCP servers: its instructions are the ones Pi and Orca give any model. Orca reads no sign-in data and puts nothing between `claude` and
Anthropic. Pi shows no cost for it: what you pay depends on how your `claude` is signed in and
on its usage settings.

One `claude` process holds the conversation and ends with the session. After a fork, a
compaction, a restart, or a change of model, thinking level or tools, the conversation is
handed to a new one, which sends it again once. Stopping an answer usually does not. That
handover relies on the format of Claude Code's own transcripts, which a new version may change.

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
| `verify` | every phase is done and no final acceptance was settled since the last one, or the trunk was merged in, the spec or a decision changed since: `/obj loop` runs it |
| `idle` | every phase is done and its final acceptance of the spec as it stands passed or was accepted |

Only one loop can hold an objective. Wait for it or use `/obj stop` before planning again.

### The conversation

The discussion uses the objective tools, each naming the loaded objective's key:

| Tool | Does |
|---|---|
| `obj_research` | the one research pass |
| `obj_update` | reads the digest or a section; writes the outcome, requirements, non-goals, constraints and design |
| `obj_decide` | adds or updates a decision |
| `obj_investigate` | runs a read-only research or audit agent at the branch tip |
| `obj_spike` | starts a spike: one question answered by experiment in a scratch worktree |
| `obj_interview` | starts the spec interview (`/obj interview`) |
| `obj_ask` | puts one question to you as a pick of two to four options, or your own words |
| `obj_context` | reloads the objective's digest, state, records and research, the model defaults and the default base |
| `obj_plan` | runs the planning gate (`/obj plan`) |
| `obj_choose` | answers a live check question with a reason, requesting a repair or a user ruling |
| `obj_loop` | starts or resumes the loop (`/obj loop`) |
| `obj_stop` | stops the running loop (`/obj stop`) |

The conversation starts planning or execution only when you say go. Telling it to build is
enough: the build starts without a confirmation. In a turn that did not come from you, such as
one a spike's findings began, it cannot start one: it says what it would build and waits. It
never approves a plan in chat, and never runs `/pr create` or `/obj archive`.

The discussion is a hub. For a question it cannot settle by talking, it proposes a route, and
you can always choose another:

| Route | When |
|---|---|
| Investigate (`obj_investigate`) | the answer is in code the research did not cover, or a plan wants an independent audit |
| Spike (`obj_spike`) | only building or running something gives the evidence |
| Interview (`obj_interview`) | a spec draft exists and may have gaps |
| A small change (`obj_loop` with an ad hoc phase) | you want one small piece of work built now, outside the plan |
| Go (`obj_plan` or `obj_loop`) | no decision is open: plan, or build the pending phases you ask for |

What a route finds is written as decisions and design points, never left in chat. `obj_ask`
needs an interactive session and fails with a clear error without one. Its answer is not
written to the objective's records: the decision written after it is the record.

**Spikes.** A spike answers one question by experiment. A writing agent works in a scratch
worktree at the objective branch's tip, inside a timebox (20 minutes unless asked otherwise,
120 at most). `obj_spike` returns at launch, and the findings arrive in the conversation when
the spike ends, if its objective is still loaded in that session. They are saved either way:
`/obj status` lists the spike.

- Nothing it builds is kept. The scratch worktree, provisioned without secrets, is removed
  when the spike ends; a removal that fails is tried again before the next spike and in an
  archive. One whose processes could not be ended is kept, named in a notice for you to
  remove, and holds the archive until it is gone. What stays is `spikes/S<n>.md`: the question, a verdict (`yes`, `no`, `partial` or
  `inconclusive`), the answer, what was tried and learned, and the limits.
- When the timebox runs out the agent is cancelled and whatever its notes held is recorded,
  as inconclusive when they held nothing. `/obj spike stop S1` ends one early, as abandoned.
  A spike whose session died is recorded as abandoned.
- A decision or a design point can name the spikes it rests on (`evidence: ["S1"]`). Evidence is
  shown in `spec.md` and `decisions.md`. It is no part of what a phase is built from, and
  changing it neither forces a replan nor a new final acceptance.
- Its scratch worktree, like Orca's other temporary checkouts, is named `orca..<kind>-…`.
  `/worktree` and the `g` view do not list those; name one in full to switch to it or remove it.
- The digest and the `o` view list the objective's spikes. It runs on the `spike` row.

**Smaller scope, always.** Ambiguity resolves to the narrower reading that still meets every
requirement; a requirement is never dropped. This rule is fixed in the planner's, implementer's
and reviewer's prompts, and the reviewer does not count that reading as a defect. When
the reading an implementer chose changes behavior, it is recorded as a decided decision
(`source: P3 (smaller scope)`). That way it shows in the digest and can be overturned. In a loop,
a decision the narrower reading cannot make, because only you can choose between two readings
that ship different behavior, is put to you as the stage's question instead.

### How a phase is built

The implementer starts from the approved goal, interfaces, files, decisions and acceptance
commands. Orca stages the candidate before checking it. Each phase gets the repository's
phase checks, its own acceptance commands and independent review. One implementer session
stays open for the whole phase: each round's findings, failed checks, your rulings and
answers, and a commit hook's refusal go to it as a further turn, while every review is a
fresh agent. One recording holds all of the session's turns. After a crash, a reload or a
failed turn a new session takes over from a brief of the phase, its open findings and the
work in the tree. Stalled reviews and unresolved issues can require a ruling. A block records an
open decision and stops the loop. After deciding it, resume with `/obj loop`. The implementer
gets the answer and existing edits. Changes to the contract require `/obj plan`.

An attempt has at most five review rounds. When a check fails again after a repair, the
conversation can request a further repair within that limit or ask you for a ruling. A pending
choice survives in the attempt journal. If the conversation was interrupted, resume the loop
and ask the conversation to read `obj_context`. Only you can authorize an exception.
A phase can reuse the previous objective commit if its checks and acceptance all pass.
A commit hook that rewrites the candidate requires fresh
review and checks. Hooks stay enabled.

When a check appears to be red at the base, Orca runs it in a separate checkout at the
recorded base, which `/obj sync` moves, and compares the evidence. A baseline entry in `baseline.json` only excuses
a matching failure. A new failure or missing proof still gates the phase. Allowing a red
check for one phase leaves final acceptance responsible for it.

Final acceptance runs on a clean committed tip, covering the repository checks, the plan's
final acceptance and all completed phases, including ad hoc and fix phases. The verifier
reviews the result against the objective, its design points and decisions. A regression can
lead to a fix phase.
Accepting gaps leaves a visible exception. Read the report in
`.orca/pi/objectives/<key>/report.md` before delivery.

On an objective branch, `/pr create` and `/pr ready` preview the title, body, verdict and
commit. Ready publication requires a pass at that tip. A final acceptance passes the spec it
judged: after an edit to the outcome, requirements, non-goals, constraints or design, or a
change in which decisions are decided or what one decides (a ruling at final acceptance
aside), verification is pending again. When verification is pending or
stale, you can start final acceptance first. Check the preview again if the branch moves.

### Checks of parallel builds

Several objectives of a repository can build at the same time. Their checks take turns, since
suites that run together collide on ports and databases, or time out, and would be read as failed
checks.

- One objective at a time runs checks, whichever Pi builds it, in the order they came. Raise
  **Checks at once** in `/orca config` when your suites can run beside each other.
- A turn is one whole run of the suite, not one check, because a check may use what the one
  before it left. Agents work and review meanwhile.
- These take a turn:
  - the checks of each review round, those of ad hoc phases included
  - a check run again at the objective's base
  - final acceptance, also when `/pr` starts it
  - `/obj sync`, from its merge to the end of its checks
  - the checks `/orca doctor` proves
  - a phase's commit, when the repository has a `pre-commit` hook, as a file or in Git's
    configuration
- These do not: `.orca/setup`, which
  [must be safe with several copies running](#worktree-provisioning-and-checks), and whatever an
  agent, a spike's included, or you run in a shell. Orca cannot hold those to it. The implementer
  is told that a command of its own may have met another build's.
- Waiting costs a check none of its timeout, and a phase none of its attempts or rounds. The
  objective's first row, the footer, the `o` view and `/obj status` say whose checks it waits
  for. `/obj stop`, now, ends the wait at once.
- When the Pi whose turn it is dies, the turn is free about 20 seconds later, when what its checks
  started is gone too. One that lives but is suspended keeps it, and the wait says
  `pid <n> does not answer`: resume or end that process, or raise **Checks at once** to go past it.
- A check whose processes cannot be ended fails its step and keeps the turn until they are gone. The
  same objective then waits for `an earlier run of its own that has not ended`.

### The `o` view

A screen in place of the chat with every objective of the repository, whoever runs it, archived ones
counted. `o` opens it from normal mode, in the hub and inside an objective, where it is the way
straight to another one. `esc` closes it and leaves you where you were, your draft untouched.

Each row has the title (`◆` marks the one you are in), what its session does, its
[state](#objective-states) and how many phases are done:

| The row says | Meaning |
|---|---|
| `! needs you: <question>` | it asked something and waits for the answer |
| `● building P2/5 review r2` | a build runs: the phase, the stage and the review round, or `final acceptance`. You can still talk to it. `does not answer`: its Pi lives but gives no sign of life |
| `● building P2/5, waits for the checks of <title>` | another objective [runs its checks](#checks-of-parallel-builds), and this one is next or in line. Nothing is asked of you |
| `● syncing with its base` | [`/obj sync`](#objective-verbs) merges the trunk in and runs the checks |
| `● working` | the model has the turn, or a command of yours runs, which is named |
| `● starting`, `■ stopping` | its session comes up or goes down |
| `○ waits for a prompt` | its session runs and does nothing |
| `◇ in another Pi: …` | another Pi owns it; the row says which |
| `○ this conversation` | this Pi was started in its worktree |
| `✕ ended: …`, `✕ did not start: …` | why its session is gone |
| `· not running` | it has no session |

The first row inside an objective and the footer use the same words. Those that need you come first,
then what runs, then the rest by state. While the view is open no row moves: a change shows in its
place, a new objective comes last, and `r` sorts again. When the objective under the cursor is
gone, no key acts until you move it.

| Key | In the list | In the details of one |
|---|---|---|
| `enter` | go into it, starting its session when none runs | the same, or open the phase or agent the cursor is on |
| `d` | show its details | |
| `x` | stop its session (`/obj close`) | the same |
| `a` | archive it (`/obj archive`) | the same |
| `s` | merge the trunk into it (`/obj sync`) | the same |
| `j` / `k` | move | move over the agents; after `i`, over the phases |
| `c` / `r` | `/orca config` / read and sort again | the same |
| `esc` | close the view | drop the cursor, then back to the list |

The details have the title, state, branch, spend, deliverable and executor, one row per phase
(`✓ done <sha>`, `● implement · review r2`, `◌ pending`, `✕ blocked on D7`) with its evidence and
diff, the open decisions, and the agents: those of the latest build and those of the discussion
(research, planning, spikes). A Pi started in an objective's worktree opens on that objective's.

They also say how many commits the trunk has that the branch lacks, what the last `/obj sync` left
to know, and which other objectives in progress plan the same files in phases not done yet. That
is advice and holds nothing back. It rests on the files the planner expected to change, so it
misses what a phase touches beyond them, and ad hoc phases, which name none.

You can read the transcript of each agent, also of a session in the background or in another Pi. Those are read from their `.jsonl` recordings, about once a second, so a reply
shows once it is finished and not as it is written. An agent of the Pi you are in streams live. The
[`a` mode](#live-agents-on-a) has only the latter: it cannot show, hide or dismiss an agent of a
background session.

A line in the chat, wherever you are, says once when an objective you are not in asks you something,
when its build finishes, blocks or fails, and when its session ends by itself, with how to go in. Nothing is said of
what you stopped, of a build another Pi ran, or of an objective whose row or details are on screen.

### Stopping and recovery

`/obj loop` requires a valid `.orca/checks.json` with a phase check. Use `/orca doctor` to
derive checks. Each agent runs in its own Pi process with restricted tools. These tools do
not provide an operating-system sandbox.

Agent stages and phase and final checks get two attempts for execution errors. A red result
goes to assessment. If execution fails twice, fix the outage and explicitly resume with
`/obj loop` to grant that step two more attempts. The attempt journal tracks this allowance.
Reopening the objective alone grants nothing. Finish interrupted attempts from an older
contract with the build that created them before upgrading.

Records are never migrated. An objective whose records are of another record version than
this build reads is refused by name, whatever you ask of it: start it again with
`/obj new`. Its branch still exists, so describe the idea differently or remove the branch
first.

Checks receive a separate `ORCA_OUTPUT_DIR` under the attempt's evidence directory. Keep
reports there or use ignored caches. A changed HEAD, index, tracked file or visible untracked
file invalidates the candidate. Inspect the named paths and preserve any work elsewhere,
restore the checked state, then run `/obj loop`. Final acceptance also requires a clean tree.

The executor holds the objective's lock and touches it every two seconds. If Pi dies abruptly:

- Every process it started stops within 5 seconds, because each runs behind a gate that watches
  Pi's pipe.
- `/obj status` shows the phase as `● interrupted` at once. About 15 seconds after Pi's last sign
  of life the `o` view does too, and the next start takes the lock over. The session's hold on its
  objective is recovered the same way. Until then a refusal says that the previous session ended
  and how long to wait.
- A journal line the crash cut short is ignored. The next write moves its bytes to a
  `*.torn-<time>` file beside the journal.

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

After worktree creation, provisioning places secrets and runs the script. Snapshots used
for planning and research, and a spike's scratch worktree, get setup without secrets. Provisioning warnings appear in the
next agent's prompt.

Setup must leave tracked files unchanged and the worktree clean. Run `/orca doctor`
when setup or checks drift from their sources.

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

- `core/` holds libraries with explicit inputs: worktrees, GitHub, subagents, conversation,
  picker, menu, layout, command, policy, questions, state, theme, workflow, execution,
  provision, and notice. It also holds the modal editor and the footer, header, mentions, and rules
  registrars.
- `session/` holds what a session knows and says about each domain: the worktree and GitHub
  read models, `/worktree`, `/commit`, `/pr`, `/discuss`, the agents' notices, and
  whether you are behind the current run.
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
