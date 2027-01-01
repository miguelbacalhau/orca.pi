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
/git worktree init --convert          # adopt the bare-repo layout (once per repository)
/orca init                        # set the repository up: provisioning script and checks
/obj new [<idea>]                 # go into a session of its own that researches and discusses it
/obj open [<slug>]                # go into an objective's session; /hub goes back out
/obj start                        # plan it for your approval, then build it, one commit per phase
/obj stop | status | archive      # stop the build, inspect, or retire an objective
/git pr create                        # draft a pull request from the objective's report; a reply opens it
```

From normal mode, `g` opens the git view, `a` the live agents, and `o` the objectives; `d` types a
message that asks the model to only discuss.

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
| **git** | With worktree support. Worktree commands and Orca expect the bare-repo layout that `/git worktree init` sets up. |
| **gh** | Optional. Authenticated, with a GitHub `origin`, it enables `/git pr` and the pull-request lists. Without it those features stay silent. |
| **Models** | Access to the models Orca's stages use; `/orca config` picks them per stage. |
| **Claude Code** | Optional. `claude` 2.1.327 or later on `PATH`, signed in, lets a row run on Claude Code, and Pi's own session too, and gives the session's model the web. See [Harnesses](#harnesses), [Claude Code as the session's model](#claude-code-as-the-sessions-model) and [Web research](#web-research). |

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
2. **Adopt the bare layout.** In a repository, `/git worktree init` says what the conversion does
   and `/git worktree init --convert` does it in place, or run `/git worktree init <url> [<path>]` to
   clone a repository straight into the layout.
3. **Set the repository up.** `/orca init` checks the layout and works out the first
   thing that is missing: a setup agent derives a worktree provisioning script and the
   repository's checks, Orca proves them in a throwaway worktree, and asks for your approval.
4. **Start an objective.** `/obj new add rate limiting to the public API` creates the branch,
   the worktree, and the records, and takes you into the objective's own session, which researches
   the code and starts the discussion. `/hub` goes back to where you were.
5. **Plan and build.** Say go or run `/obj start`. It posts a plan in the chat, and builds it once
   you say so there, in your own words. "Plan it and build it" does both without waiting for you.
6. **Watch.** Press `o` for all objectives: who needs you, what is building, and each one's
   progress, open decisions and agent transcripts.
7. **Deliver.** Once every phase is done and the delivery is verified, the work is ready to
   land. Ask the objective's session, which names your project's own way: what you said, else
   what the repository's instructions say, else how recent work reached the trunk. Rebase and fast-forward, a merge and a pull request are
   equal, and where nothing tells, it asks. It lands and pushes nothing until you say so; where
   landing needs a rebase, it rebases and final acceptance runs on the new tip first. Where the
   delivery is unverified it says what is open first: whether that lands is your decision. For a
   project that lands by pull request, `/git pr create` drafts one from the report and shows it in
   the chat; reply to open it. Once the work is in the trunk, `/obj archive`.

## What you get

### A modal editor

The extension takes over Pi's editor with four modes:

- **normal**
- **insert**, which refuses `/` and `!` lines.
- **cmd** (`/`), the command line, where commands run as they are written: Pi's `/` commands
  and those only this line knows (`/hub`, `/abort`, `/quit`). The mode's box stands for the `/`,
  so `/obj start` is typed as it reads. A completion menu sits above the input.
- **shell** (`!`, labelled SH), which runs Pi's `!` bash lines and completes `@` file
  references.

Pasting works in every one of them and runs nothing by itself. In the command line and the shell
line a paste is typed text at the cursor, on one line: its line breaks become spaces. In normal
mode it opens insert with the text in the draft, or, when it is one line that begins with `/`,
the command line with that line; nothing is sent or run before enter.

In Pi's fullscreen mode, a selection with the mouse that begins in the text of the input stays in
it, also when the pointer leaves the box: it takes neither the mode's box nor the input's borders.
A double click takes a word and a triple click a row of the text. What is copied from a draft is
the text as you typed it: a long line that only wraps on screen is copied as one line, and the
line breaks you typed stay. A paste that the draft shows as a marker is copied as that marker.
One that begins on the box or a border takes whole rows of the screen, as Pi selects them, and
one ends when the input is another conversation's or its box changes its size.

From normal mode, `g` opens the git view, `a` the live agents, `o` the objectives (the
obj mode), `h` [what is wrong](#health), and `n` [what waits for you](#notifications-on-n). `d` is insert for
[only discussing](#only-discussing).

Each of those views has a command of its name that opens it when typed alone, inside an
objective too: `/git`, `/agents`, `/obj`, `/health`, `/notifications`. `/git`, `/obj` and
`/health` have verbs, which are what the keys of their view run; the other two have none.
Without a terminal `/obj` and `/health` say their status, and the others that the view needs
one.

Those five fill the screen in place of the chat, and they look and work alike. Everything is in
a box, with its title and its counts in the border. The list comes first, with `›` and a
highlighted row where the cursor is, from the moment it opens. More about the selected row is in a
second, muted box: beside the list from 120 columns, below it on a narrower screen. A remark
about the whole list, and the answer to a key that could do nothing, is the last line of the
list's box. The last row of the screen has the keys that do something for the selected row, and
at its right end, always, `? keys` and what `esc` does.

The letter that opens a view opens it from every other view too, whatever screen of it you are
on, its details and its keys included: `n` in the objectives goes straight to the
notifications. That view starts as it does from normal mode, and its `esc` closes it to normal
mode: no view remembers the one you came from. A view's own letter does nothing in it.
So none of these five letters is a key of any view for anything else. `d` and `i` open only
from normal mode.

| Key | In every one of them |
|---|---|
| `j` / `k`, `↓` / `↑` | Move the cursor of a list, or scroll a text. A list stops at its ends |
| `ctrl+u` / `ctrl+d`, `pgup` / `pgdn` | Half a page, a whole page |
| `home` / `end`, `G` | The first and the last row; the top and the end of a text |
| wheel | The same, in the box under the pointer |
| `tab` / `shift+tab` | The next and the previous box |
| `enter` | Open the selected row |
| `r` | Read again |
| `?` | Every key of the screen you are on, and on its last line which Orca runs |
| `o` `g` `a` `h` `n` | Go straight to that view |
| `esc` | One step back; from the first screen, close: to normal mode, never to another view |

`x` only ever takes a row off a list. What ends something is a capital: `X` closes an
objective's session and removes a worktree. A key acts on the row that the screen showed
selected when you pressed it, never on one the cursor reached since.

No command of Orca's takes the input to ask you something. One that says enough is done, and
says what it did. Where something would be lost it refuses, says what, and prints the exact
command that goes ahead (`/git worktree remove <name> --discard`, `/obj close <slug> --stop`). A real
question, such as a plan, a setup to install or the draft of a pull request, is an
entry in the chat that [waits there](#objective-verbs): you answer it with an ordinary message,
whenever you like. A list opened by a command you typed (`/obj open`, `/obj archive --undo`,
`/git worktree`) is the one thing that takes the input, in pick mode (labelled PICK): `enter` picks
and `esc` cancels. What a session of an objective's own tools or another extension asks is
relayed the same way.

In a Pi run by another program (`pi --mode rpc`), the same questions reach that program as Pi's
own dialogs, with the document in the question and the default choice first. What waits in
the chat is answered there by a prompt, as a message typed in the terminal answers it. What those dialogs
cannot carry (the kind of question, its objective, the descriptions, the default, and that it was
withdrawn) goes beside them, as [`src/core/questions/api.ts`](src/core/questions/api.ts)
describes. A command that needs a picker or a menu, such as a bare `/obj open`, says in one line
what to type instead.

### Worktrees as a first-class citizen

The extension expects a bare-repo layout: `.bare/` holds the repository and every worktree sits
beside it.

`/git` is the command of the git view: typed alone it opens the view, as `g` does, and its first
word says what a line is about: `/git worktree …`, `/git pr …` or `/git commit`. `/git help`
lists all of it.

- `/git worktree init` says what converting a conventional repository does, and changes nothing.
  `/git worktree init --convert` does it in place: it moves `.git` to `.bare` and checks the branch
  out as a sibling worktree. It deletes nothing: when every file arrived there, it prints the
  `rm` command that deletes the old ones, and otherwise says what to check first.
  `/git worktree init <url> [<path>]` clones a URL into the layout instead.
- `/git worktree` picks a worktree to switch to. `switch`, `default`, `add` and `remove`
  do what they say, and none of them asks: `add` stays where you are and prints the
  `/git worktree switch` that goes there. `remove` deletes the worktree and Pi's saved sessions of
  it, keeps the branch and prints the `git branch -d` that deletes it. It refuses a worktree
  with uncommitted changes, naming them, until you add `--discard`. Files that git ignores go with
  the worktree unnamed, as with git's own `git worktree remove`. Where a submodule there has commits
  or a stash that are nowhere else, it names it and wants `--discard-commits`. It also refuses the
  worktree of an objective another session owns, or that a build, a spike, planning or
  provisioning works on. Nothing merges a worktree's branch for you: that is git's own
  `git merge`, or a rebase, in a shell.
- `/git commit` commits what is staged, or everything pending when nothing is staged. When no message
  is given, a subagent drafts it, and the commit is made with that message, which is shown with
  how to change it (`git commit --amend`). When the branch, its commit or the changes are others
  by the time the draft is written, nothing is committed and the drafted message is printed.
- `pi --worktree <name>` starts in a worktree.

Outside the layout, every verb of `/git worktree`, and `/orca` and `/obj`, point at
`/git worktree init`.

### Pull requests through `gh`

`/git pr show`, `comments`, `checks`, `web`, `refresh`, `create`, and `ready` act on the active
worktree's pull request. Only `/git pr create` leads to a new one. It drafts the
title and body with a subagent and puts the draft in the chat as a question that waits, like a
plan: nothing is pushed or opened by the command. A reply of yours, sent with that draft before
you, opens it exactly as shown, or changes the title or the text, which shows the changed draft
again, or drops it. Before it opens anything it asks GitHub again which repository `origin` is
and that the branch has no pull request, and checks that the branch has not moved since the
draft was shown; the commit goes to the very address that was checked. When a push or the
opening fails, or the session ends in between, the chat says what GitHub has by then, and "may
have been pushed" where GitHub does not say. `/git pr ready` asks nothing, checks that GitHub has
the pull request at the commit that is meant, and says which pull request it marked and what
that merges into. A branch with several open pull requests needs the number (`/git pr 128 ready`).
Everything degrades to silence when `gh`, auth, or a GitHub `origin` is missing.

The session's model reaches these through tools, as it reaches `/obj` and `/health`:

| Tool | What it does |
|---|---|
| `git_pr` | `/git pr create` and `/git pr ready`, only when you ask for a pull request in a message of yours, and `/git pr refresh`. It is never called because work is finished, and `create` only puts the draft in the chat: opening it stays your reply |
| `git_pr_answer` | passes your reply to a draft on: open, change or decline |
| `git_worktree` | `/git worktree add` and `remove` with their setup and guards, in the hub only and only when you ask. A removal deletes Pi's saved sessions of that worktree, as the command does, and uncommitted changes go only when you said so; a submodule's commits that are nowhere else only when you said that too. Files that git ignores go with the worktree. The worktree you are in is removed once the reply is over; what you write or stop before that takes it back. Outside the layout it does `/git worktree init` |

The default worktree is a setting, which `orca_config` changes. The rest has no tool on purpose:
a switch, the view and `/git pr web` move you or show you something, and listing, merging, committing and reading a pull request are what git and `gh` do in the
agent's shell.

### Only discussing

`d` in normal mode is insert under another name, DISC, for talking ideas and problems through.
The model reads one more sentence under each message you send from it, also one sent while it
works: "Discuss only: talk this through and make no code changes."

- It asks and blocks nothing: tools, commands and `!` lines work as always, and what runs goes on.
  Only a plan is never approved by a message from here, not even in advance.
- The mode you press `enter` in decides, not the one you typed in. As from insert, sending goes back
  to normal mode: `d` again for the next one, or `i` for a plain one. Nothing stays on.
- It works on the conversation you are in, the hub's or an objective's.
- The chat shows a `~` before the message instead of the sentence. A message you get back,
  as with `alt+up` and `/fork`, is what you typed.

### A git view on `g`

A screen in place of the chat. The worktrees are in one box, with the cursor on the active
one as it opens. With GitHub reachable, a Pull requests box under them lists every open pull
request: its number, check verdict, review decision, branch and title. The number is a link, so
clicking it opens the pull request. The status of the active worktree, and as much of its log
as fits, are beside them from 120 columns and under them on a narrower screen; their titles say
whose they are.

| Key | Action |
|---|---|
| `tab` / `shift+tab` | Move between the worktree and pull request lists; each keeps its cursor |
| `enter` | Switch to the selected worktree, or review the selected pull request here |
| `v` | Review the pull request of the selected worktree, or the selected pull request |
| `b` | Open the selected pull request in the browser |
| `d` / `X` | Make the selected worktree the default, remove it |
| `+` / `c` | Add a worktree, commit |
| `r` | Read everything again: the worktrees, the status and log, and GitHub |
| `esc` | From a review back to the lists; from the lists, close |

The last row offers what does something for the selected row: on the active worktree there is
nothing to switch to or to remove, and `v` is there only for a worktree that has a
pull request. A key is not offered, and does nothing, where its command would only refuse: `X`
on the default worktree or a locked one, `b` while the session is at the bare root or on a
detached HEAD, `c` with no active worktree to commit in.
Inside an objective the keys that change the worktrees are not on the last row: the objective
answers each with why it does not run it. A review is one box with every unresolved thread whole, by file, and the
submitted reviews; `j` / `k` and the page keys scroll it, and its bottom border says how much
is below. There, `b` opens the browser and `A` shows resolved threads and those of bots too.
What could not be read is said in the box, and `r` reads again; threads that could not be read
again stay, under a line that says they are the read before.

### Live agents on `a`

The screen fills with the live transcripts of every subagent this session is running, Orca's
stage agents included. They sit side by side and are drawn like the chat: markdown replies,
tool calls with their results, and tokens as they stream. From 80 columns a list on the left
has them by name, each with how long it runs or ran; on a narrower screen there is no list, and
the keys work in the transcripts alone.

The keys work in one box at a time, the one with the colored border: the list first, where
they move its cursor, or a transcript, which they scroll.

| Key | Action |
|---|---|
| `tab` / `shift+tab` | The next or previous box: the list, then each transcript; with one agent zoomed, the next or previous agent |
| `j` / `k`, `ctrl+u` / `ctrl+d`, `pgup` / `pgdn`, `home` / `end`, `G` | In the list, move the cursor; in a transcript, scroll it, to the end where it follows again |
| wheel | The box under the pointer |
| `enter` | Zoom: give the selected agent's transcript the room of them all, beside the list; `esc` is back at all of them. Not offered where it has that room already |
| `space` | Hide or show the selected agent |
| `x` | Take a finished agent off the list |
| `ctrl+o` | Expand tool output and prompts |
| `t` | Show thinking in the log; hidden, only the current thought shows, on the last row |
| `R` | Take the list off the screen, or put it back |

A finished agent leaves the screen unless it has focus. A failed one stays, marked `✕`, until
dismissed; with its transcript on screen, its [notification](#notifications-on-n) is seen and
stays too. A pane's title ends with the agent's tokens, `↑12.3k ↓4.5k`: fresh input (cache
reads and writes left out) and output. Each spawn also leaves an `<id>.jsonl` recording: one
line per event of the session, from its `session.start` to its `session.end`. Tokens are
recorded, never a cost. The interactive session records itself the same way, one recording per
session instance, holding only what happens while that instance runs.

The recording is the only file an agent leaves, whichever harness ran it: neither Pi nor Claude
Code saves a session of its own for it, so neither offers one to resume. `ccusage` counts the
agents from their recordings, and works out the price: they are under Pi's sessions, in
`~/.pi/agent/sessions/orca/` (with another agent directory, there, and `ccusage pi` takes it as
`--pi-agent-dir`), so they show as Pi's, with the project `orca`. The interactive session's own
recording is not counted there, since Pi's session file already is. The
[sessions of an objective](#going-in-and-out-of-an-objective) are in the same directory and are
counted as they are: they are Pi's own session files.

A log reads like the chat, whichever harness ran the agent. Claude Code's calls have the rows of
Pi's own tools, folded the same way; an edit shows the replaced text without line numbers, which
Claude does not report. Any other tool has Pi's short row, and an agent's answer in JSON is drawn
as a written reply, with headings and lists.

Every recording of a repository goes to one directory beside Pi's own sessions,
`~/.pi/agent/sessions/orca/<name>/`, so whoever looks through sessions finds both in one place.
The name is the repository's and a short id, such as `my-project-3fa9c1`. Linked worktrees share
the directory, and no checkout ever holds a log, so `/git commit` cannot pick one up. Pi's `/resume`
does not list the recordings.

The chats of the objectives are there too, one Pi session file for each session of an objective:
`<objective key>-<YYYYMMDD-HHMMSS>.jsonl`, by when it began (UTC), which only Pi writes. A
recording is named `<YYYYMMDD-HHMMSS>-<agent>-<id>.jsonl`. `/resume` does not list those either:
an objective's chat is opened by opening the objective.

The repository remembers the name in `<git-common-dir>/orca/log-root` (`.git` in an ordinary
clone, `.bare` in the bare layout), so it keeps its recordings when you move or rename it, and
over `/git worktree init`. A copy of the repository records into the same directory as the original
until you delete that file in the copy. Outside Git, and for a checkout whose git directory is
kept apart from `.git` (`git init --separate-git-dir`, where Git cannot tell a linked worktree
where the main checkout is), nothing is written there, and the id comes from the path: such a
directory starts a new one when it is moved.

Deleting a repository leaves its recordings and its objectives' chats: remove its directory under
`sessions/orca/` yourself. Should Pi's agent directory lie inside a checkout of the repository, the recordings go
to `<git-common-dir>/orca/logs/` instead, or to `~/.orca/logs/<hash>/` when a checkout could
stage that too, and `ccusage` does not find them there. Directories are private to you (`0700`), files `0600`. Objectives and workflow
journals refer to a recording by its session id.

### Web research

The session's model has one tool for the web, `web_research`, whichever model it is: in the hub,
in an objective's session and in a Pi outside any repository. It asks a question, Orca starts a
Claude Code agent with WebSearch and WebFetch, and only that agent's answer comes back: a few
sentences and the links they rest on. The pages stay in the agent's own transcript, which the
[agents view](#live-agents-on-a) of that session shows like any other. An objective's room does
not list it: there the call's row and its recording are what is left of it.

- **It needs Claude Code.** `claude` on `PATH` and signed in, as for a `claude` row. Without it
  the call fails and says what to do. Orca checks no login: it reports what Claude Code said.
  That login is Claude Code's own, so `claude` in a terminal signs in, and Pi's `/login` does not.
- **Only the web.** The agent has no tool for files, the shell or MCP servers, and none of your
  Claude Code settings. It runs in an empty directory outside every checkout, so it reads nothing
  of the repository, its instructions included, and knows only the question, in which an `@path`
  attaches no file. The model is told to ask one that is complete in itself, without credentials
  or private code.
- **A page is data.** The agent reports what pages say and is told never to act on them. Its
  answer is cut at 8000 characters and reaches the model marked as data, not instructions.
- **The model waits for it**, as for a shell command: usually under a minute, and five at most,
  after which the agent is stopped. You can type meanwhile, and `/abort` stops it. Questions asked
  in one reply run side by side.
- **One model.** The agent runs on `claude-sonnet-5-6` at low effort. It is no row of
  `/orca config`: only the `claude` harness has web tools.

In the chat a call is a `Web` row with a title the model gives it, what the agent does while it
runs, and then how many pages the answer links and how long it took. Opened, it has the question and the start of the
answer.

### Agents for any task, on any model

Say "look up how others do this", "have gpt-5.5 investigate that bug", "try it three ways" or
"ask Opus for a second opinion", and the session's model starts an agent for it with
`spawn_agent`: in the hub, in an objective's session and in a plain Pi alike, and as many as there
are tasks. They work in the background and you go on talking. Each answer comes into the chat
when it is there, and the model tells you what came of it. It may also start one by itself where
a piece of work can go on beside the conversation.

- **It can do what a task needs**: read and change files, run commands and use the web. The model
  can take some of that away, as for an agent that must change nothing. The agent is told to do
  its task and nothing beside it: to leave what is uncommitted alone, to commit and push nothing
  unless the task says so, and to keep out of other worktrees. Those are instructions, not a
  sandbox: it can do what you can do in a terminal.
- **Where it works.** In the session's directory, beside you, or in a scratch worktree of its
  own, which the model asks for when something is built or several agents change files. That one
  is made at the commit your directory is on, beside the other worktrees (in an ordinary
  checkout, with Orca's recordings), and set up by `.orca/setup` without secrets. It has nothing of
  what is uncommitted in yours. It goes with the agent when every file in it is as the setup left
  it, those that git ignores too; else it is kept, and the answer says where it is.
- **It knows only the task.** It sees nothing of the conversation, so the model is told to give
  it one that is complete in itself. It reads the repository's instructions as any agent does,
  and on pi also the `AGENTS.md` and the system prompt of your own agent directory.
  One that has a shell or can edit gets the project's skills, and on Claude Code its hooks and
  MCP servers, as the agents of a build do; on pi your own skills too, and the project's only once
  you trust it. One that only reads gets none of them. On
  Claude Code the repository's deny rules hold. On pi nothing applies them: the agent can read
  any file your account can, a `.env` included, and what it reads goes to that model's provider.
- **The web on pi** is [`web_research`](#web-research), which runs on Claude Code. Where that is
  not signed in, an agent on pi goes without the web and the answer says so.
- **The model, the harness and the thinking level** are what you named, and else what the
  default row of `/orca config` comes to. A model says its harness by itself:
  `claude-opus-5-6` runs on Claude Code, `openai/gpt-5.5` on pi, and an id that one provider
  alone has needs no provider. A harness named alone runs on the default row's model where it
  is that row's harness, and else on its own default. A thinking level must be one the model
  takes; the row says the one that runs.
- **No other model in its place.** What is not offered starts nothing, and the model is told
  what is. That holds for the default too: a stored model or harness that is offered no more
  is not made up for, and a name that begins with a provider is that provider's model, never a
  gateway's that has the same text for an id (`openrouter/openai/gpt-5.5` is that one's name).
  Every reply is then checked for the model that wrote it. Should another answer, as when a
  provider or Claude Code falls back from a model that is overloaded, the run is stopped and
  gives no answer. An added snapshot date or a gateway's route in the reported name is the
  same model; any other name is another, so a server that reports its models under names of
  its own cannot be asked this way.
- **It takes the time its task takes**, unless you or the model name a limit in minutes. Ask what
  runs, or say to stop one: the model does both (`spawned_agents`), and you hear what a stopped
  one had said by then. What it started and left running, as a server, goes on when it answered, and
  the answer names it; it ends when you quit Pi, and at once when the agent was stopped, failed or
  had a worktree of its own. `/abort` ends the turn, not the agents. `/new`, `/resume` and a fork are refused
  while any runs, and name them. `/reload` and quitting stop them; what they had said by then is told
  after the reload, or when you open that session again.
- **For a short question** the model can wait for the answer instead, as for a shell command.
  `/abort` then stops that agent.
- **Its answer is data**, marked so for the model, with the model that wrote it. One over 16000
  characters reaches the model as its start and the file that has all of it, beside the
  agent's recording. One that ended at the most its model may write in a reply is given as a part.
- **It never comes before you.** An answer waits for a moment in which no turn runs and nothing you
  sent is on its way to the model, for up to a minute after you sent it. Where Pi takes longer
  than that to begin with your message, as when another extension holds it back, an answer may
  begin first, and Pi then refuses your message with an error.

Known limits: on pi a fallback is caught where pi reports the model that answered, and some of
its provider clients do not, so an Azure deployment that you pointed at another model answers
under the name you asked for. On Claude Code, a command the repository's settings name for
signing in (`apiKeyHelper` and the like) is Claude Code's own to run, as in any `claude`
started there. One that only reads
starts offline on pi: a search tool that pi has not downloaded yet is not fetched for it. A process
that moved itself out of the group its shell gave it, as a daemon does on purpose, is not found as
the agent's, and outlives it.

In the chat a call is an `Agent` row with a title the model gives it, then the model that really
runs, and a second row when the answer came, with how long it took. Opened, they have the start of
the task and of the answer; all of it is in the agent's log on `a`, the
[agents view](#live-agents-on-a) of that session. An objective's room does not list it there, as with web
research: it belongs to no objective. A call that came to nothing says why, with the model it was
asked for, and opened what its harness said.

### Claude Code's skills

Pi looks for skills in `.pi/skills` and `.agents/skills`. The extension adds Claude Code's:
`~/.claude/skills/`, and `.claude/skills/` from the worktree's top level down to where Pi runs. The
model sees each one's name and description and loads it when a task matches; `/skill:name` loads
it by hand. A project's skills are left out while you do not trust the project. After adding a
skill, run `/reload`.

Orca's agents on the pi harness load none of the extensions Pi would find, so Orca names them
the project's `.claude/skills` itself, and never your own: the agents of an objective (research,
planning, reviews, the build, spikes) and the setup agent, where they have a tool to read a file
with. The drafters of `/git commit` and `/git pr create` get none.

### Notifications on `n`

Whatever comes up by itself and is yours to look at is in one list, and in no chat. The footer
says its head, and `n`, in normal mode or in any other view, shows all of it: what you have not seen first, then what
you have, each the newest first.

```
┌ Notifications · 4 · 1 needs you ─────────────────────────────────────────────────┐
│ › ! objective  Gear, sockets and seals   Build plan 1?                        4m │
│   ✕ agent      scout                     failed after 2m 10s                  9m │
│   ✓ objective  Chi stances as cards      its build ended · Finished           1h │
│   · health     your project              The checks may be out of date           │
└──────────────────────────────────────────────────────────────────────────────────┘
 enter open                                                      ? keys · esc close
```

Each row has a mark, where it comes from, a title, what there is to say and since when. The mark
is `!` for what needs you, `✕` for what failed, `■` for a warning, `✓` for what finished and `·`
for what is only to know.

| Row | Its mark | Until |
|---|---|---|
| An objective asks you something, a plan above all | `!` | you answered it |
| An objective's session finished a reply, and nothing else of it runs | `!` | you wrote to it and its next turn began, another reply took its place, you closed its session, archived the objective, or hid the row |
| A build an objective's session ran ended | `✓`, `■` or `✕`, as it went | another build of it began, you closed its session, archived it, or hid the row. `/new` in its room ends none of that |
| An objective's session ended by itself or did not start | `✕` | a later session of it is up, you closed or archived it, or hid the row |
| An objective's session tells of a problem, or what the hub's model asked of it came to nothing | `■` or `✕` | you were told it in its chat, or hid the row |
| Something of [health](#health) is open | `·`, or `!` when it stops a build | it is fixed, marked done or dismissed |
| A subagent of this session failed, and no workflow owns it and no command reports it | `✕` | you hid it, or this session ended |

- A row stays until what it says is over: seeing it does not end it. One you have seen is dim,
  under all you have not, and still counted. It calls you no more: the title's `needs you` and
  the footer's color are for what you have not seen and for what waits for your answer. You have
  seen a reply or an end once you were in that objective, and a failed agent once its
  transcript was on screen in `a`. A reply you have seen reads `your turn`. A question is
  never seen: it waits until it is answered.
- The list is what is true now, and what you have seen or hidden is kept with it, so a
  `/reload` shows the same. Quitting Pi keeps none of that for an objective's rows and a
  failed agent's; a health item you dismissed stays dismissed, since that is a mark in its
  records.
- **`enter`** opens the row, and **`x`** hides it where that is yours to do: the last row of
  the screen offers `x hide` only on such a row. On one that cannot be hidden, the last line
  of the box says why. `x` is for what the row says: when it says something else by the time
  you press, nothing is hidden and the row is drawn anew. A title or a reason too long for its
  column ends in `…` after its last whole word, and under 100 columns the reason has a line of
  its own under the title, or, where the box is too short for two lines a row, what the title
  leaves of its one line.
- `j` / `k` and the other scroll keys move and stop at the ends, `r` asks every source again,
  `?` shows the keys, and `esc` closes.
- **An objective** is one row, by what it asks first, then a reply you have not read, then what
  ended there last and you have not seen; only then by what you have seen, the reply before the
  end. Nothing is said of what you stopped or of a build another Pi ran, and having an
  objective on screen in the `o` view ends none and sees none. `enter` opens it as `/obj open`
  does. What the hub's model asked of it in vain, or a problem its session told of, is said in
  full in its chat once you are in, and is over by that. Of an objective that is archived, only
  such a problem that nobody told you stays a row, and `enter` says it in full. `x` hides what
  the row says and all of that objective you have seen already; what you have not seen under
  it shows next. A question cannot be hidden. Inside an objective the list and the footer leave
  that objective out; when you leave, what is not over there is back, dim. Opening an
  objective in the conversation that owns it ends what its session left. All of this is said
  of the sessions this Pi runs, not of those in another Pi.
- **A row of health** names whose it is to fix (your project, Orca itself, this machine, how
  Orca is used), as the health view does, and then what is wrong, and that it was seen again when it was. `enter` opens the health view
  with that item under the cursor, which settles nothing: the keys under the list there say what
  fixes it. `x` is `/health dismiss`. Health is the repository's: every Pi in it has
  these rows.
- **A failed agent** opens in the `a` view, on its transcript, also from inside an objective,
  and is seen by that; only `x` takes its row away, here or on the agent in `a`. An
  objective's own session has no such list: its chat says it, in an `Agent` row.

### A status footer

One line. From left to right the footer shows:

- the project and the branch (in git's color)
- the extension statuses
- at the right end the context window's share in use, the model, and the thinking level

The project is the repository's name, not the path: the directory that holds its `.git` or
`.bare` (a bare `foo.git` reads `foo`), whichever worktree of it you are in and whatever its
branch is called. So `~/dev/foo` reads `foo`, and `~/dev/orca.pi/main`, a checkout named like its
branch `main` beside `orca.pi/.bare`, reads `orca.pi · main`, as an objective's worktree there
does with its own branch. A directory inside a checkout reads as the checkout does. Outside a
repository it is the directory's own name, and `~` at home. It is read from `.git` once per
directory, and git is not asked. A submodule reads as itself.

The share turns yellow above 70% and red above 90%, as in Pi's own footer. On a narrow terminal
a status that has less to say gives way first, as the one about what waits for you below, and
then the left side is cut at its end; the share, the model and the thinking level stay. The session's
name, token totals and cost are not shown.

Inside an objective the footer is that objective's: its worktree and branch, its statuses, and
at the right end the share, the model and the thinking level of its session, in the same place
and colors. The three are left out until that session has said them, never filled in with the
hub's, and once it ended the last it said stay for as long as its chat is kept.

Which Orca runs is not shown either, with one exception. Inside an objective whose session runs
another Orca than the hub, the right end says that session's, dim: `orca 6db4b9f`. A session
stays on the Orca it was started with, so this one is on older code until Pi is restarted. The
running Orca is the short commit of the checkout its code was loaded from, read once as the
extension loads, so again after `/reload`. A `+` follows it when tracked files there differ from
that commit (`orca 6db4b9f+`); a copy whose commit cannot be read, as one that is no git
checkout, shows the package's version instead. `/health status` says the running Orca in full when
its row is opened: the commit, its day and the directory.

What waits for you is one status, last on the left side, and no line in the chat:

```
 orca.pi · main · ! 6 · gear-sockets-seals: Build plan 1?                          34.1% · opus · high
```

It is the head of the [notifications](#notifications-on-n): how many there are, then one of
them, by its short name where it has one.

- **Which one is named.** Of what you have not seen, the newest of what needs you; with none,
  the newest of what failed; else the newest of the rest. What you have seen is named, in the
  same order, only when there is nothing else. One alone has no count:
  `! gear-sockets-seals: Build plan 1?`. With none there is no status.
- **The color.** That of the one it names, with the `!`, while something you have not seen
  needs you or failed. Otherwise it is dim and has no `!`:
  `3 · your project: The checks may be out of date`, `gear-sockets-seals: your turn`. What you have
  seen is still counted.
- **On a narrow terminal** the text it quotes is cut first, between two words, then the name goes, and the count
  stays longest. The model's side is not pushed out.

While this session runs an Orca build, the footer also shows a short indicator in its
status color: `⠋ orca P3 of 6 review`, `! orca needs you`, or
`■ orca stopping`. What else runs beside the conversation has one too, until it ends:
`⠋ orca planning`, `⠋ orca researching`, `⠋ orca spike S1` (`⠋ orca 2 spikes`) and
`⠋ 2 investigations`. Inside an objective these are its session's.

### Chat rows that say who spoke

Whatever is no prose of the model's is a row, and every row has one shape: who speaks, the state,
then what happened and what else there is to say of it.

```
 User     Look at @src/core/shell/groups.ts and ask astra for a second look.

 File     src/core/shell/groups.ts · 158 lines
 Read     5 reads
 Shell    5 commands · 1 failed
 Agent    Second look at how replies are grouped · gpt-6.3-astra
 Git    ✓ Added orca-steer on fix/steer
```

A closed row is one line. On a narrow terminal its last details go first, then the end of its text,
after a whole word; a very narrow one loses the labels. A row that needs you (`!`) or that failed
(`✕`) wraps instead, so that it always says what to do. Rows that follow one another touch, and an
empty line parts them from everything else. The other marks are `…` for what runs and `✓` for what
an objective, git or health brought about; a tool that simply worked has none. A `~` is on a
message of yours that asked to only discuss.

Click a row to open it, or press `ctrl+o` for all of them: the same line, with the rest under it.

- `User` is you: your messages, the commands you run with `!`, with the end of what they printed,
  and a `~` as the mark of a message sent from [Discuss](#only-discussing).
- `Read`, `Write` and `Shell` are the files the model reads, those it changes and the commands it
  runs: one row for all of a reply, from your message to the end of the model's work. While it
  works the row counts them and names the last, `Shell  … 3 commands so far · git branch -a`, and
  after it `Shell    7 commands · 1 failed`. A single one is the command or the file itself.
  Opened, it has each in order, whole and with what it printed or changed.
- `File` is what you mentioned with `@`, `Skill` a skill the model loads or `/skill:name` hands it,
  and `Rule` a path-scoped rule of `.claude/rules/`, when a matching file brings it in.
- `Agent` and `Web` are the model's [agents](#agents-for-any-task-on-any-model) and
  [web research](#web-research). In an objective's chat `Agent` also says when a subagent of its
  session fails and no workflow owns it, unless its spawner reports the failure itself; in the hub
  that is a [notification](#notifications-on-n). `/git commit` and `/git pr create` report a failed
  drafter once, in their own error, with where its transcript is.
- `Obj` is an objective: its context lines and tool calls, a plan put to you or installed, a phase
  done or blocked, a build's end, and an archive. `Hub` is what the hub's model asks of one.
- `Git` is a worktree added or removed, a commit, and a pull request opened or marked ready.
- `Health` is what sets the repository up and fixes it: the status, what a fix asks and what came
  of it, `/orca init` included, and the model's own fixes and marks.
- `Orca` is a Pi that hosts objectives with an older Orca than the one that is loaded.
- `Pi` is a compaction, or the summary of a branch you left.

The tools of other extensions look as those extensions draw them. These rows are session entries,
so they come back on `/resume`, and what they say never reaches the model. Progress lines and
replies to a query stay Pi's own transient lines.

A reply's row is worked out from the session whenever the chat is drawn, so it is the same after
`/resume`, `/reload`, `/tree` and a compaction. A message put to the model in the middle of its
work, yours or an extension's, begins a new row. Pi's HTML export does not know these rows: there
every command and every read is the row Pi makes of it.

Thinking shows only while the model works. With thinking hidden, which `ctrl+t` toggles and Pi
remembers, it leaves nothing in the chat, and the model's current thought is the working line
above the input: one row, replaced by the next thought and gone when the reply ends. Orca cannot
hide thinking for you, since that is your setting: press `ctrl+t` once. While thinking is shown
in the chat, the working line stays Pi's own, so nothing is said twice. An objective's room does
the same on its working row, and an agent's log on its last row, by its own `t`.

An objective's tool calls stay out of the way of the conversation:

- A call that only reads the objective or loads instructions leaves no row, neither while it
  runs nor after, and neither does the hub's look at the objectives. What a build had decided
  for it is a notice of its own.
- What a reply writes to the objective is one row. A change to the spec names what changed by
  id, as in `Spec · R3, R4 added · G1 changed`; the text is in the spec, which `s` shows. A
  decision says what was decided, `D7 decided · LF, never CRLF`, or the question while it is
  open or deferred. Several of them in one reply are said by id alone,
  `D2, D3, D4 decided · D6 open · R3 added`, with how many failed, and `ctrl+o` shows each in
  full.
- A build is three rows, and the model's reply explains them. The plan you approved is one line,
  `Building plan 2 · 4 phases · <title>`, with its phases when opened. It is said once the build
  has started: where it does not start, one message says that the plan is installed, what keeps
  the build from starting and what to do, and nothing says that it is built.
- The phases a build finishes and the decisions it makes are one row that grows,
  `P2–P10 done · 3 decided`; opened, it has a line for each phase with its commit and each
  decision whole. What the model does to decide comes under it. A phase that is blocked keeps its
  own line, and your message begins another row.
- A build's end is said once, by its own notice: how it ended and the title, and what is wrong
  (`Finished, not verified: 2 defects`, why it stopped and what goes on from there). Opened, it has
  the branch, what is not verified, by its kind, what was decided (the first five, the rest in the report) and
  where the report is. The model is told too, without a second row, and its next reply names the
  decisions that change behavior.
- A row's title names a model only when the call ran an agent: the planner's, a spike's, an
  investigation's.
- A write the model got wrong and repeats by itself is one row, `Update failed · …`, with
  the whole error on `ctrl+o`. What you act through (planning, a build's start and stop,
  research, an investigation, a spike) says its error in full.

## Orca

Orca takes a feature from a one-line idea to a reviewed, integrated branch. Its unit of work
is the **objective**:

- a branch `feature/<slug>`
- a worktree `orca-<slug>` beside yours
- records that track the work as it goes: outcome, decisions, phases, report

Three commands split the work: **`/orca` is about the repository, `/health` about what is
wrong with its setup, `/obj` about an objective.**

- `/orca` sets a repository up and configures it: `init`, `config`.
- `/health` says what is wrong and fixes it: `status`, `setup`, `fix`, `done`, `dismiss`,
  `reopen`. Typed alone it opens the [health view](#health), as `h` does.
- `/obj` is for one objective at a time: `new`, `open`, `close`, `start`, `stop`, `status`,
  `spike`, `archive`.

A verb given to a command that lacks it gets the usual unknown-verb line.

- A bare `/orca` prints its verbs.
- A bare `/obj` opens the [`o` view](#the-o-view), and a bare `/health` the health view.
  `/obj open` is the picker and `/obj status` the status, which a bare `/obj` prints where
  there is no terminal. `/obj help` and `/health help` print the verbs.
- A mistyped verb gets a one-line list of the verbs. Wrong arguments get only that verb's
  usage, as with `/git worktree` and `/git pr`.

### Going in and out of an objective

The Pi you start is the hub: a conversation of its own, tied to no objective. Each objective has
its own session, a Pi in the background in the objective's worktree. `/obj new <idea>` and
`/obj open [<slug>]` go into it, starting it when it does not run, and its conversation takes the
place of the chat. The session is only the objective's chat: the objective itself is its records,
and every session loads it from them. The first row says which objective it is and what it does (needs you, building, planning, researching, a spike that runs, working, waits for a prompt).
**`esc`** in normal mode or **`/hub`** goes back out; from any other mode `esc` leads to normal mode first. Going out stops nothing
and answers nothing; only `/abort` interrupts. [`o`](#the-o-view) or `/obj open <slug>` goes straight from one objective to another.

Inside, the input talks to the objective and to nothing else:

| You type | It goes to |
|---|---|
| a prompt | the objective; while it runs, it steers it |
| `alt+enter`, `alt+up` | the objective: a follow-up, and what is queued back into the input |
| `/abort` | the objective: interrupts it, and puts what was queued back into the input |
| `/obj …`, `/git commit`, `/git pr`, skills, prompt templates | the objective |
| `/compact`, `/model <provider>/<id>`, the keys for the next model and thinking level, copying the last reply | the objective |
| `/new` | the hub, which ends the objective's session and starts a new one with an empty chat; you stay where you are |
| `!command`, `!!command` | a shell in the objective's worktree |
| `@file`, a pasted image, the external editor | the draft you are in; files are those of the worktree |
| `/obj open`, `/obj new`, `/obj close`, `/obj archive`, `/reload` | the hub, which does them from where you are; its model hears nothing of it |
| `/quit`, `ctrl+d`, `ctrl+c` twice | Pi itself |
| `o` | the list of [all objectives](#the-o-view) |
| `/orca config` | the repository's settings, as in the hub |
| `g` | the git view of the objective's worktree. `/git commit` and `/git pr` run in the objective; `/git worktree`, so switching, adding and removing worktrees, is refused |
| `a` | the objective's own subagents, since it was opened. They run in its Pi, so a reply shows once it is whole |
| the rest of `/orca`, `/git worktree`, Pi's other commands and pickers | refused with a line: go out first |

- Each conversation keeps its own draft, input history and scroll position. A paste, an external
  editor or a command that is slow goes where you started it, also when you have moved on.
- The footer says where the objective's session works, what it has to say and, at the right end
  as in the hub, its context share, model and thinking level, never the hub's; and which Orca
  that session runs when it is another than the hub's. The row above the input says only what
  the session does.
- A dialog of the objective you are in comes up in the input, as in any Pi; its plan
  [waits in the chat](#objective-verbs) instead. A dialog takes no key until you have paused: what you type meanwhile goes on into the draft. Those
  of other objectives wait for you, among the [notifications](#notifications-on-n). While one is on screen it has the keys:
  `esc` leaves it open and goes out, where `o` works, and `ctrl+c` cancels it. What the hub asks meanwhile waits until
  you are out, and the first row says so; what it reports is shown inside too, as `Hub: …`.
- **`/new`** starts a new session of the objective you are in, as it does a new chat in any Pi.
  The objective goes on where it stands: its spec, its decisions, its plan and what is built are in
  its records, and a plan that waits for you is asked again in the new chat. What was only said in
  the old chat, the new one does not know. It is refused, with a line that says what runs, while a
  turn, a build, a planning pass, an investigation, a spike's turn, the research, a command or
  the worktree's setup runs: wait for it, or stop it first. It takes no words: say them in the
  new chat. The draft and the input history stay.
- Each session's chat is a file of its own beside the [recordings](#live-agents-on-a),
  `~/.pi/agent/sessions/orca/<name>/<objective key>-<time>.jsonl`. Opening an objective goes on in
  the latest one, by the time in its name; the earlier ones stay there to be read, and nothing
  opens them again. Delete them all and the objective begins a new chat the next time it is
  opened. `/obj archive` leaves them where they are.
- When a session ends or crashes, its conversation stays on screen with the reason, and
  `/obj open <slug>` starts it again. Nothing restarts by itself. After a crash the objective can
  be opened again only after about 15 seconds, and the screen says so.
- `/reload` comes back to the same objective, its session still running. Drafts and input history
  are kept, and the scroll position is not. Pi reloads only while the hub is idle and nothing
  you paste into an objective is still on its way.
- After an update of Orca, `/reload` brings in the new code for everything but what launches and
  follows the sessions, which goes on running them and stays as Pi started it. The hub then says so
  in the chat, with both commits: quit Pi and start it again to host the objectives with the
  installed code. It says so at each reload until then, and never ends a session by itself.
- Quitting ends Pi at once and everything it runs: `/quit`, `ctrl+d` on an empty draft and
  `ctrl+c` twice, in the hub and in an objective, also in the middle of a turn. Nothing is asked.
  Every session ends with it, and every build, planning, investigation, spike and other agent in
  them, with the commands they started: each is told to stop and gets a moment to record that,
  and what has not ended within about a second is killed. What was cut off is what a crash
  leaves: `/obj start` goes on with a build from its last finished step and plans anew what a
  planning had not presented yet, an investigation is lost and has to be asked for again, and a
  spike stays listed as running until the next spike or an archive records it as abandoned. An
  objective whose session had to be killed can be opened, and its build started, again after
  about 15 seconds. A tool that does not let go of its turn cannot hold Pi: it exits by itself
  two and a half seconds after the key. What an agent's command put in the background
  ends with that agent, and so with the quit, a server included. Only what a check, the setup or a
  command in your own chat left in the background is out of reach once its parent has ended, and
  may go on, and so is what moved itself out of the process group it was started in.
  A `!` command itself ends with the quit. A git command that is cut off is told to end before
  it is killed, so that it leaves no `index.lock` behind.
  A git command of Orca's own that was moving a phase's files is not waited for either: it
  finishes or is cut off, as in a crash.
- `/obj open` hosts no session when Pi runs an Orca that lies in a worktree of the same
  repository, whose code an objective may change. Start Pi with another Orca, or work in the
  worktree itself: `cd orca-<slug> && pi` loads the objective as its own conversation.

### The plan and the spec beside the chat

On a wide terminal, an objective's plan and its spec open in a panel right of its chat, in the
objective's room and in a Pi that has the objective loaded. The input stays yours all the while:
the panel takes no key that you type into a draft, and typing, sending, answers and the model's
replies go on as without it.

- A **plan that waits for your approval** opens by itself, and closes once it is approved. A revised
  plan opens again. What it shows is the proposal as it was presented, from the records.
- The **spec** opens by itself when it is written or changed after you first went into that conversation,
  and follows every further change.
- In normal mode, **`p`** opens the plan (the one that waits, or else the installed one) and
  **`s`** the spec; the same key closes it again. **`j`**/**`k`** scroll a row and **`J`**/**`K`**
  half a page while it is open, and the wheel scrolls whatever it is over.
- **`esc`** in normal mode closes it. Only the next `esc` goes out of an objective. What you
  closed stays closed until you open it or something new arrives.

The panel takes two fifths of the width, at most 100 columns, and leaves the chat at least 80: it
needs a terminal of 125 columns and Pi's fullscreen mode (`/settings`, TUI mode). Elsewhere `p`
and `s` say that there is no room, and the plan is in the chat as before. Pi's own search stays
with the chat. A selection with the mouse stays in what it began in, the chat or the panel, in an
objective's room too: it takes no row of the other one and not the rule between them, also when
the pointer leaves it or it begins on the panel's title. In a room, on the panel's title and
while something lies over the screen it takes what is on screen: it does not scroll the chat and
does not follow the rows once they scroll. It ends when what it began in shows something else:
the chat of another objective, another document, or the panel opens or closes. A row of the chat
that holds an inline image has no panel beside it.

### Managing objectives by chatting in the hub

You can also stay in the hub and tell its model what you want:

- **Ask where things stand.** It reads every objective, and of one its spec, plan, decisions, report,
  last answer and what it waits for. Reading starts nothing.
- **Have an objective created** from what you discussed: say so, or run `/obj new` without an idea.
  It writes down what was settled, and the objective's session starts with the research. You stay
  where you are.
- **Pass something on** to an objective, whose session starts when it does not run (a missing
  worktree is added back first). The message
  arrives as the hub's, not as yours, and waits until the session is done with what it does. One still
  waiting when Pi quits is lost.
- **Have an objective started**, without being asked back, and only when you asked for it in the
  hub. An approved plan is built. Without one the objective is planned, and the plan waits in its
  session's chat for your approval. Say "plan it and build it", or that a plan which waits there be
  built, and it is, up to the phase you name: your words are recorded with the objective as the
  approval. Asked only for a plan, or for one that is changed, the hub has that made and builds
  nothing, also where a plan is installed already. An approval in advance that you gave before
  still holds for the new plan, and the hub says so. A small phase of its own, as
  `/obj start <instructions>` builds, it starts from what you say too.
- **Have something stopped**: a build after its current phase, after one you name, or at once, a
  planning, investigations or a spike. Your approval in advance is taken back the same way.
  After an update and a `/reload` a session may still be followed by the Orca from before. What
  that one cannot carry whole is refused until you restart Pi, and said to be.
- **Have a session closed**, as `/obj close` does, and what runs in it stopped when you say that too,
  which takes back an approval in advance as any stop does.
- **Have an objective archived**, or an archived one restored, without being asked back, and only
  when you asked for it: it does what `/obj archive` and its `--undo` do, and refuses what they refuse.

What is yours stays yours: approving a plan, answering an objective's questions, cancelling and
publishing happen on your word and never on the model's own idea. The hub says what waits and how to go in. It hears of what it asked for
(a question, a reply you have not read, the end of a build) with your next message, and never starts to talk by itself.

For small work that needs no objective the hub has Pi's normal tools. Its `edit` and `write` are
refused in the worktree of an objective and in Orca's records; `bash` is only told to keep out.
All of this is there only in a Pi with a terminal that can host sessions and was not started in an objective's worktree.

### Ask instead of typing

Whatever you can type, the model does when you ask for it in words, with the command's own code and
its guards. A tool that changes something acts only in a turn you began, and what it cannot do it
answers with what stands in the way.

- An objective's chat does what is about that objective. A worktree, Orca's setup and other
  objectives are the hub's: ask there. Where another objective stands, either chat says.
- What only moves your screen stays yours: opening a view or an objective, and switching worktrees.

### Objective verbs

- `/obj new [--base <ref>] [<idea>]` creates an objective: the branch `feature/<slug>` from the
  base (the default worktree's branch unless you name one), the worktree `orca-<slug>`
  provisioned in the background, and its records. Then it goes into the objective's session,
  which starts with the research. It refuses a branch or worktree that already exists.
  - Without an idea, in the hub, its model creates the objective from what you discussed there, and
    you stay in the hub. When nothing was settled it asks you.
  - Research runs once, in an isolated snapshot of the base. It reports how things are, and
    the approaches the idea could take here with their trade-offs, which the discussion puts
    to you as options.
  - Your idea is kept as you typed it, in `objective.md`. The discussion never rewrites it.
  - The discussion follows in the objective's conversation, a few questions per round. It writes the
    spec as it goes, rendered in `spec.md`: the outcome, requirements `R*`, non-goals,
    constraints `C*` and the design, a list of points `G*` with a title and a text each. It
    also writes one decision `D*` per question, either raised (`open`) or settled
    (`decided`). No phases, interfaces or file ownership are written during the discussion.
  - A removed design point's id is never given again.
  - Before planning it interviews you about the spec's real gaps, section by section, and whenever
    you ask it to. Tell it to just plan to skip that.
  - When you say go and no decision is open, it plans or builds, as `/obj start` does.
- `/obj open [<slug>]` [goes into an objective](#going-in-and-out-of-an-objective). Without a
  slug it opens a picker. One that another Pi owns is not gone into: the refusal names the owner.
  - Starting Pi in `orca-<slug>`, or switching into it, loads the objective into that session
    instead. `/new`, `/resume`, `/fork`, `/reload`, or a switch elsewhere unloads it. All but
    `/reload` are refused while a build, planning, an investigation or a spike runs there.
  - The session that has an objective loaded owns it, and keeps it while its build or a spike
    still runs there. A second session can load the same objective to read it: the digest, the
    records and the `o` view. Whatever changes it is refused, naming the owner. Once the owner
    has ended, the next change or `/obj open` in the second session takes it.
  - Opening never authorizes planning or execution.
- `/obj close <slug>` closes the background session of the objective you name. When that would
  stop a build, planning, an investigation, a spike or a turn at work, it refuses and says
  which; `/obj close <slug> --stop` stops that too, and takes back an approval in advance. The conversation
  and the records stay, `/obj open` starts the session again, and `/obj start` goes on with the build.
- `/obj start` takes the objective forward from where it stands:

  | It has | `/obj start` |
  |---|---|
  | no plan | plans, without an interview, and posts the plan for you to approve |
  | a proposed plan that waits | approves and builds it; one that came into the chat only after you gave the command is shown instead, and when the spec changed a new one is made, which waits for you |
  | an approved plan | builds it phase by phase in the objective's worktree, or resumes, then runs final acceptance |
  | a plan that no longer fits: a design point the next phase cites or a repository check changed, or a blocked phase cannot go on unchanged | plans again and asks you |
  | an open decision, no outcome or no requirements | says what is missing |

  - Nothing is built from a plan you did not approve. When the plan changes while `/obj start` waits
    for the objective to finish a turn, it does nothing and says so: run it again. To change a plan that is fine, tell the
    objective what should change.
  - `--until P<n>` stops after that phase. While a build runs, it moves where that one stops, nearer
    or further, and `/obj start` alone has it go on to the end of the plan; saying so in the chat or
    to the hub does the same. `/obj start <instructions>` adds one small phase of its
    own to the plan, ahead of the pending ones, builds that one and stops, unless `--until` names a
    later phase. It is refused while a phase is active. `--until` approves a plan that waits
    like `/obj start` alone, and builds it up to that phase. `/obj start <instructions>`
    approves nothing: it only ever builds the installed plan, and is refused when there is none, or
    with `--until` while a newer one waits for your approval.
  - **The plan.** The planner reads the objective branch as it is committed and writes the
    whole plan. It and the plan review read in the objective's own worktree while that is on
    its branch with nothing uncommitted, and in a temporary snapshot of the branch otherwise.
    When the worktree changes while they read, the plan is made again in a snapshot, unless
    the branch or the objective changed too, which puts it out of date. Each phase is one reviewable commit, with its dependencies, files, acceptance
    commands, and the requirements, decisions and design points it realizes. A design point binds
    only the phases that cite it, and the whole plan lists those that none does.
  - A plan that fails validation goes back to the planner once. The plan review checks it against the
    objective, its decisions and the code; critical or high findings get one revision, which is final
    and which no review sees. The plan's title says what came of it: `the review found 4 problems in the
    first draft; the plan was changed for them`. A `!` stands there only when the plan was not changed
    for a serious one, or the planner does not say so. The whole plan has each finding with the planner's answer, and you can ask the
    conversation about them.
  - **Your approval.** The plan is posted in the objective's chat as its phases, a line each; `ctrl+o`
    and [the panel](#the-plan-and-the-spec-beside-the-chat) show it whole, with its review and the
    design points that no phase cites. It waits
    there while the input stays yours, also over a restart, for as long as you take. You answer it
    with an ordinary message:
    - "go", "looks good, build it": the plan is installed and one build of exactly what you
      reviewed starts. "build up to P2" stops after that phase, also when that message's build has
      to be tried again; your next word can lift it. `/obj start`, with or without
      `--until`, does the same. The chat says so in one row, `Building plan 2 · 4 phases ·
      <title>`, which has the phases once it is opened.
    - "split P3 in two": it is planned again with that.
    - "why is P2 before P3?": you get an answer, and the plan goes on waiting. A question, or a
      yes with a condition, approves nothing.

    There is no way to install a plan without building it; a plan you do not want built yet
    simply waits. The model reads your message and judges whether it orders the build: a yes to
    another question of its own is none. What it cannot do is approve on its own idea: an
    approval counts only while it answers a message of yours, so none comes from a turn that a
    result or the hub began, and a message from the [Discuss mode](#only-discussing) approves
    nothing. When you order the build of a plan that may never have been on your screen, it is
    built, and the answer says which plan that is and that you may not have seen it. Your own
    words are recorded as the approval. When the
    objective, its decisions, its branch or the installed plan changed since the plan
    was made, your approval installs nothing: `/obj start` makes a new plan, as the model does for
    your word, and that one waits for you again. When your repository's checks changed, a plan that
    still fits them is built, with the checks as they are now, and a line in the chat says which
    changed. One that does not, since it ends a check that runs something else by now, is as out of date as
    the others, and the answer names the checks. Where a plan that
    still fits them has none left that runs after each phase, no build could begin, and it goes on
    waiting. A new date alone, as a setup that is tested again
    gets, changes nothing. When
    Orca was cut off between your approval and the installation, the plan waits again, and never
    goes on by itself.
  - **Your approval in advance.** You need not wait for the plan. Say "plan it and build it", or
    while it is made "when it is ready, go on, up to P2", and the next plan is built as soon as
    it is there. It is still posted, for you to read, and the chat says what it was built on:
    `Building plan 2 · 4 phases · as you said before it was ready: “…”`. A serious finding of its
    review that the plan was not changed for holds nothing up: the plan's row says what it
    is before it is opened, here and wherever a plan is posted, and this one says that there is one.
    - It is kept with the objective, over a reload and a restart. The digest, `/obj status` and
      the `o` view say that it stands, with your words. It
      holds for one plan: the one that is installed uses it up. A planning that fails, a plan
      that is out of date before it is ready, or one that cannot be built does not, and you are
      told that it still stands.
    - What you ask to change meanwhile does not take it back: the plan that is made is given up,
      and the one that is built is made with what you said. "Show me the plan first" does, and
      so does stopping the planning, or a build that is only starting. "Plan it" alone is no approval.
    - One message approves one plan. What you wrote before you took an approval back, or before you
      approved another plan, approves nothing any more, however late it arrives.
    - After a restart nothing is planned again by itself. A plan that was ready when Orca was cut
      off is built once the objective is loaded again.
  - A plan that waited when Orca was updated from a version that took `1` or `2` is posted again in
    this form and approved the same way. `2`, which only saved a plan, is gone.
  - Planning again keeps completed work. It waits for active phases and for open decisions, other
    than one a blocked phase waits on.
  - Finished work you do not want any more is dropped by a decision of yours. Say so in the chat:
    the decision is recorded, the requirements and design points that fall with it leave the spec,
    and the next plan marks the phase, as `P2 Export · dropped by D5`. You see that before you
    approve it. A dropped phase stays in the plan and the report as a record and counts nowhere:
    its checks do not run at the final acceptance, no fix phase restores it, and `3/4 done` leaves
    it out. What only it did for a requirement that is still in the spec needs another phase, and
    the final acceptance runs again. Orca never concludes from a rebase or a missing commit
    that work was dropped, and a decision it made itself in a build drops none. A dropped phase
    stays dropped if you change the decision later: the work comes back as a new phase. Dropping
    a phase takes no code out of the branch by itself. A deliverable that is unverified
    since a phase was committed with something open stays so when that phase is dropped, until a final
    acceptance finds that gone.
  - A phase that removes or replaces what an earlier check runs ends that check: the plan names it, as
    `P5 Remove the exporter · ends the checks export-test`, and says why when you open it. Once the
    phase is done, nothing in the objective runs that check any more: no later phase, no final
    acceptance and no fix phase. It may be a check of your repository too. That one is left out for
    this objective alone, and the build's end says that `.orca/checks.json` still has it:
    `/obj archive` takes it off once the work is on the main branch. Only a plan ends a check, and its review judges
    whether it is right: never because the check fails. Where the one revision after that review ends
    another, the plan says that nobody judged that.
  - The digest says when a pending phase no longer fits the design (`G2 changed under P2: replan`).
- `/obj stop` stops the running build after its current phase, and says which that is;
  `/obj stop now` stops it at its next checkpoint, and the phase stays active. During final
  acceptance there is no phase: `/obj stop` lets it run to its end and records what it finds (a
  fix phase it adds waits for `/obj start`), and `/obj stop now` ends it at once with no verdict
  recorded: `/obj start` goes on after the checks that had finished. One that is still
  starting never begins, and its plan stays installed. Without a build it stops
  the planning or, without that, the investigations, at once. The objective stays, and
  `/obj start` goes on. A stopped build never restarts by itself.
- `/obj spike stop <S<n>>` stops a spike this session runs. One without findings yet is recorded
  as abandoned, its scratch worktree is removed, and the conversation is told its question is
  still open. You
  can also just say so in the chat; the conversation never does it unasked. A spike that waits for your judgement it ends
  without one, whichever session ran it; one stopped in a later turn ends with what it had
  found before. A spike whose session is gone is settled by it too.
- `/obj status [<slug>]` prints the digest of the objective you are in, or of the one you name: its state, each phase's live row, open
  decisions and the executor, how the last build ended and what it decided for you, without a model
  turn.
- `/obj archive [<slug>]` lands or sets aside the objective you are in, or the
  one you name, and ends its session, but never a build: stop that first. It asks nothing:
  it says what was removed, what is kept and where, and the `--undo` that brings it back.
  You can also just ask for it, in the hub or in the objective's chat.
  - An objective that landed loses its worktree and branch. Landed means every phase is done,
    `feature/<slug>` is in the trunk, and nothing is uncommitted.
  - Any other objective is set aside: a dirty tree becomes one `wip:` commit, the tip is kept
    at `refs/orca/archive/<slug>`, then the worktree and branch go.
  - The repository's checks that the plan's finished phases ended are taken off `.orca/checks.json`,
    each where the commit of the phase that ended it is in the trunk, rebased or not, and whether the
    objective counts as landed or not. Nothing
    runs for it, and a line says which went and where the list from before is kept (under
    `.orca/pi/doctor/replaced/`). Where that commit is not found there, as after a squash, the check
    stays, and a line says so. They go by their id and by what they run:
    a check that runs something else by now stays, and so does every edit of yours to what stays. Other objectives
    have the new list from their next build on. If the list cannot be read or written, or the trunk
    moves while the work is looked for in it, the objective is archived all the same, the list stays
    as it is, and the line says why. `--undo` puts none of them back.
  - It refuses while another session owns the objective, while a build or planning pass holds it,
    while another session runs one of its spikes, while a spike waits for your judgement (it
    names the `/obj spike stop S<n>` that ends it unjudged), and from inside the objective
    worktree. This session's running spikes are stopped, and what interrupted spikes left behind
    is removed.
  - It commits and removes only in the worktree that this repository has registered at the
    recorded place, on the objective's branch. It refuses, and changes nothing, when the worktree
    was moved or is on another branch, when another directory stands in its place, when it is
    locked (`git worktree unlock` first), when a submodule there has work of its own, a stash, or commits that no remote of it has (its own or ones the
    objective's commits name; push them first), deinitialized or not, and when a
    file is staged in one version and changed again since.
  - `/obj archive --undo [<slug>]` recreates the branch from the kept tip; without a slug it
    opens a picker. The next `/obj open` adds the worktree back, provisioned.

`new`, `open`, `close`, `status <slug>` and `archive` work from the hub. `start`, `stop` and `spike`
are said to the objective itself: go in first, or
[ask the hub](#managing-objectives-by-chatting-in-the-hub) to start or stop it.

### Repository verbs

- `/orca init` sets a repository up for Orca.
  - It checks the layout, pointing at `/git worktree init` outside it.
  - It shows the provisioning and checks state.
  - When the setup or the checks are missing, hand-written or drifted, it does what
    `/health setup` does for that, without asking first: what gets installed is what you
    approve. With both current it says so and runs nothing.
- `/health` is how anything of [health](#health) gets fixed, and only ever because you asked.
  - Alone it opens the health view, as `h` does, inside an objective too. Without a terminal
    it says the status instead.
  - `/health status` says in the chat what is wrong and what fixes it, then, when its row is
    opened, the state of the setup, the checks and the secrets and which Orca answers. Of
    many saved reports it names the newest: the view has them all.
  - `/health setup` works out the setup script and the checks anew, also when nothing is
    wrong. A setup script that is only out of date, or that nobody stamped, is tested first
    and kept as it is when it still works. See [Worktree provisioning and checks](#worktree-provisioning-and-checks).
  - `/health fix <id>` runs the fix of that item. A report's id may be shortened while it
    names one.
  - `/health done <id>`, `dismiss <id>` and `reopen <id>` record what you decided.
  - The session's model has these as tools. It may read the status whenever it likes
    (`health_look`). It fixes (`health_fix`, `/orca init` too) and marks (`health_mark`) only
    when you ask it to in a message of yours, and then without asking again. What a fix
    proposes still waits in the chat for your reply, and for a report that an objective
    fixes the model creates that objective with its own tool.
- `/orca config` opens the configuration menu. The session's model reads the same settings, and
  changes them when you say so (`orca_config`): all that you asked for in one go, or none of it.
  - General sets the default worktree, the same setting as `/git worktree default`, and **Checks at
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
  | `plan-review` | the review of a proposed plan, before you approve it, and audits of a plan |
  | `implement`, `code-review` | phase work: the implementer, which also fixes what its reviews find, and the reviewer |
  | `verify` | final acceptance |
  | `setup` | the setup agent |
  | `spike` | a spike's experiment |
  | `health` | the validator of a [health](#health) signal |

  The table lives in `<root>/.orca/configs/orca.json`, shared by every worktree. `/git commit` and
  `/git pr create` draft on the default row.

  Each attempt freezes the rows it can use when it starts: a phase its `implement` and
  `code-review` rows, final acceptance its `verify` and `code-review` rows. An interrupted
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
  with the files they import by `@path`, and keeps Claude Code from loading its own copy. Imports
  work as Claude Code documents them: from the directory of the file that has them, four deep,
  and not in code spans or fenced blocks. One that leads out of the worktree, as `@~/…` does, or to no file is not read
  and stays the text it is. A stage reads the same instructions
  whether or not you ever trusted the workspace in Claude Code, and reads them once. Orca
  never reads or writes that trust. In a workspace you have not trusted, Claude Code ignores
  the project's `permissions.allow` and says so in the transcript; the project's hooks still
  run.
- **Only the tools its stage grants.** Reading stages get Read, Grep and Glob. Stages that
  write also get Bash, Edit and Write. Research gets Bash beside the reading tools, to look
  things up (git history, the issue tracker), and is told to change nothing. The final
  inspection gets it too, to try what was built, under the same rule. Every other call is denied, and a stage whose Claude
  Code reports a different tool set fails instead of running. A few more are offered and may be
  missing: Yield, which waits for background work, to every stage, and TaskStop to those with Bash.
- **The project's skills are files it may edit.** Claude Code asks a person before any change
  under `.claude`. Orca answers for you, for stages that have Edit or Write: yes for a file that
  really lies in the worktree's `.claude/skills`, no for settings, hooks and everything else, and
  no where an `ask` rule of the project's wants a person to look. The project's `deny` rules, and
  a hook of its that denies, hold as ever. A hook that only asks does not stop an edit of a
  skill: Claude Code does not say that one asked.
- **No trailer that names Claude.** Orca turns off the attribution that Claude Code otherwise
  asks for at the end of a commit message or a pull request. What belongs there is your
  repository's to say, in its instructions.
- **The web where it helps.** The implementer, spikes and research also get WebSearch and
  WebFetch. Planning, audits, reviews and the final inspection do not: they judge what is in
  front of them. On the `pi` harness no stage has web tools. The session's own model asks through
  [web research](#web-research).
- **MCP servers only with a shell or a tool that edits.** A stage that is granted Bash, Edit
  or Write gets the servers of the worktree's `.mcp.json`, with `${VAR}` references expanded
  from the environment. Every stage of Orca's has a shell, also those that only read, look or judge: a
  tracker may be such a server, and their instructions let them only read there. An agent with the
  reading tools alone, as `spawn_agent` can start one, gets none, whatever the project's settings allow.
- **Commands that Claude Code would ask about.** Nobody is there to answer. A command runs when
  only Claude Code's own mode is what asks. It does not when a rule (`ask`, `deny`) or a hook of
  your project's asks, nor when Claude Code's own safety check does: a removal it finds dangerous or
  cannot check, as `rm -rf $D/x` or a `sh -c` script with an `rm` and functions, or a change of
  files it guards, as those under `.claude`. The agent is told Claude Code's reason, which often
  says how to write the command so that it passes, and the recording has it.

Thinking `off` disables thinking, `minimal` and `low` run at low effort, and the other levels
map by name. `off` was run once against each offered model (Opus 5.5, Sonnet 5.5, Haiku 5.5
and Fable 5.2 on Claude Code 2.1.347, Opus 5.6 and Sonnet 5.6 on 2.1.355): each accepted it,
answered, and returned no thinking. What a model does without showing it cannot be seen from
outside. The implementer's fix turns continue its one Claude Code session.

A stage whose `CLAUDE.md`, `AGENTS.md` or `.mcp.json` is not a regular file inside its
worktree, such as a link that leads out of it, is not read: the instructions fail the launch,
and the servers are left out with a notice. A file that is only imported fails no launch.

On the `pi` harness Pi loads the instructions by itself, the `AGENTS.md` before the `CLAUDE.md` of
a directory. It knows no imports: an `@path` in them is only text there.

### Claude Code as the session's model

Experimental. `/model` offers Claude Code's models under the provider `claude-code`, and you can
switch to and from them in the middle of a session. `ctrl+s` on one there makes it the default for
new sessions; `pi --provider claude-code --model claude-opus-5-6` starts on it once. Pi stays in charge: it keeps the conversation,
runs every tool, compacts and forks, while your own signed-in `claude` only answers. It needs
the same two things as a `claude` row, and loads none of your Claude Code settings, tools,
memory or MCP servers: its instructions are the ones Pi and Orca give any model. Orca reads no sign-in data and puts nothing between `claude` and
Anthropic. Pi shows no cost for it: what you pay depends on how your `claude` is signed in and
on its usage settings. Pi's session file says 0 for it, which `ccusage` takes as the price;
`--mode calculate` has it work one out from the tokens.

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
| `planning` | a proposed plan is not installed and no decision is open, or the first plan is being made |
| `researching` | the research of a new objective runs, and no plan is installed |
| `blocked` | a phase was set aside and waits on a decision; `/obj start` builds what does not depend on it |
| `discussing` | a decision is open, or there is no plan yet |
| `ready` | a phase is pending |
| `landed` | every phase is done and `feature/<slug>` is in the trunk |
| `verify` | every phase is done and no final acceptance was settled since the last one, or the branch, the spec or a decision changed since: `/obj start` runs it |
| `idle` | every phase is done and its final acceptance of the branch and the spec as they stand passed or failed. Where the deliverable is unverified, `/obj start` runs that acceptance again |

Only one build can hold an objective. Wait for it or use `/obj stop` before planning again.

To take in what landed on the trunk, tell the objective's conversation, "rebase against main" or
"merge main", or do it yourself in the worktree. Do it between phases, with no build running.
Finished phases stay finished, failures are compared with the new base, and `/obj start` runs final
acceptance again. A phase that was interrupted does not go on from another commit: `/obj start` is
then refused and says how to put the branch back. A build that stops because one of its agents
moved the branch says the same itself. When commits were made on top of where the phase began, it
says instead how to take them back and keep their work (`git reset --soft`): do that when they
are the agent's work on the phase, which then goes on with what was written. When the agent was
cut off after it committed, the phase cannot go on either way, and the build says so.

### The conversation

The discussion uses the objective tools, each naming the loaded objective's key:

| Tool | Does |
|---|---|
| `obj_research` | the one research pass |
| `obj_update` | reads the digest or a section; writes the outcome, requirements, non-goals, constraints and design |
| `obj_decide` | adds or updates a decision |
| `obj_investigate` | runs a research or audit agent at the branch tip, in the background: neither changes anything, and both can run commands to look things up: research in a snapshot, an audit in the objective's worktree where that is the tip |
| `obj_spike` | starts a spike: one question answered by experiment in a scratch worktree; continues one that waits for you with your feedback, ends it with your judgement, and stops one when you say so |
| `obj_interview` | starts an interview about the spec, or one section of it |
| `obj_context` | reloads the objective's digest, state, records and research, the model defaults and the default base; or says where another objective stands |
| `obj_plan` | plans, or plans again when you ask for a changed plan, for your approval, or to build it at once when you ordered that; it runs in the background |
| `obj_settle` | decides for a running build how a phase goes on, only among what the build offers, or answers the agent that builds; with a reason |
| `obj_start` | starts or resumes the build of the installed plan, builds the plan that waits when you order it, and records your approval of one that is still made |
| `obj_stop` | stops the running build, else the planning, else the investigations (`/obj stop`), and takes back your approval in advance |
| `obj_archive` | archives the objective when you ask for it (`/obj archive`), once the reply is over; what you write or stop before that takes it back |

The conversation starts planning or execution only when you say go. Telling it to build is
enough: the build starts without a confirmation. In a turn that did not come from you, such as
one a spike's findings began, it cannot start one: it says what it would build and waits. It
never approves a plan of its own accord, drafts a pull request only when you ask for one, and archives only when
you ask it to.

The discussion is a hub. For a question it cannot settle by talking, it proposes a route, and
you can always choose another:

| Route | When |
|---|---|
| Investigate (`obj_investigate`) | the answer is in code the research did not cover, or a plan wants an independent audit |
| Spike (`obj_spike`) | only building or running something gives the evidence, or only seeing it tells you what you make of it (a prototype, a mock) |
| Interview (`obj_interview`) | the spec has real gaps, or you ask for one |
| A small change (`obj_start` with an ad hoc phase) | you want one small piece of work built now, outside the plan |
| Go (`obj_plan` or `obj_start`) | no decision is open: plan, or build the pending phases you ask for |

The spec is the source of truth and stands alone: the planner, the implementers, the
reviewers and the final inspection go by it alone, whatever your idea, the chat or an issue
says. An issue only tracks the work. So the discussion writes what matters in an issue or another
outside document into the spec itself, and a reference only says where it came from. The plan
review reports a requirement, constraint or design point that only points outside the spec for
what it asks, and the agents of a build take no requirement from an issue: where one differs,
the spec wins. They may still write a result to one where the spec or the project asks for it.

Before it offers to plan, the discussion looks for what the spec assumes that nobody has seen
or tested, and proposes a spike for it in one line; small, clear work goes straight to the
plan. For a question of direction it may propose two or three spikes as variants to compare.
After you judge a spike it writes what you approved into the requirements and the design, and
what you rejected and why into the decisions; the design points and decisions cite the spike.

What the discussion asks, it asks in the chat, with the options numbered when there are some, and
your next message is the answer: a number or your own words. Your answers, like what a route finds,
are written as decisions and design points, never left in chat.

**Spikes.** A spike answers one question by experiment. A writing agent works in a scratch
worktree at the objective branch's tip, inside a timebox (20 minutes unless asked otherwise,
120 at most). `obj_spike` returns at launch, and the findings arrive in the conversation when
its agent has answered, if its objective is still loaded in that session. They are saved either way:
`/obj status` lists the spike.

- Its code is kept, for reference only. Before the scratch worktree is removed, what the
  spike wrote there goes to a ref of its own (`refs/orca/<key>/S<n>`, a commit on the tip it
  started from): `git show` it, never merge it (what was only staged is beside it, on `<ref>-staged`). A spike that changed no file has none, and
  files that git ignores are not kept. A worktree whose code could not be saved (it holds a repository of its own, or the branch has a submodule) is kept and
  named in a notice, again at each later spike; the next spike or an archive tries again, and
  removing it yourself gives the code up. A spike that waits for you is left alone by later
  spikes: its code is saved again before its next turn and when it ends.
- The scratch worktree, provisioned without secrets, is removed when the spike ends; a
  removal that fails is tried again before the next spike and in an archive. One whose
  processes could not be ended, or where a shell of yours works, is kept, named in a notice
  for you to remove, and holds the archive until it is gone; its code is saved by the next
  spike or archive that finds nothing working there. `spikes/S<n>.md` has the
  question, a verdict (`yes`, `no`, `partial` or `inconclusive`), the answer, what was tried
  and learned, the limits, what the code only fakes (hardcoded data, skipped errors, missing
  parts), how to look at it, and the ref.
- A spike can wait for you. Started as yours to judge (`judge: true`: a prototype, a mock,
  anything to look at), it does not end when its agent has answered: it waits, and its
  worktree stays for you to look at, with nothing of the spike running in it. The chat says
  where it is and what to run or open. What you want changed continues it: the agent takes
  another turn in the same worktree, inside a new timebox, and it waits again (stop a preview
  you started there first: no turn runs beside it). What you say
  of it ends it: your words are recorded as its judgement, its code is saved and the
  worktree removed. Only a message of yours ends it; the model cannot judge for you.
  - It waits over a restart and a reload, and no later spike's cleanup touches it. If its
    worktree is gone when it goes on, it is made again from the tip the spike started on,
    with the code its ref holds. A turn that fails, runs out of time or dies with its session
    leaves what the turn before found, and it waits on: the notes of a turn out of time only
    add to the lists, and its answer is quoted in the limits. Its code is saved after every
    turn, and before one too, so what you changed in the worktree yourself is kept; the ref
    in its findings names the latest (`S1-2` after `S1`, each earlier one left as it was). A turn that leaves the worktree as the branch has it
    leaves no ref. While its code cannot be saved, no further turn changes it.
  - Ending it signals nothing in its worktree: a preview you started there keeps it until
    you stop that, and the next spike or an archive removes it then.
  - Until you have judged it, no plan is made: while it waits, and while a turn of it runs,
    `obj_plan`, and `/obj start` or the hub's start where they would plan, refuse and name it. Say
    to plan without it, and the spike is ended first, also while its turn runs or while a plan is
    made already: its code and what it found or had noted are kept, and the planner reads them.
    That is part of the planning, which `/obj stop` stops. While a spike cannot be ended, nothing is planned. `/obj spike stop S1` ends it without planning. Building a plan you approved is not held up. An archive
    refuses while it waits, and names that command.
  - It is not counted as work that runs: quitting and switching ask nothing about it.
- When the timebox runs out the agent is cancelled and whatever its notes held is recorded,
  as inconclusive when they held nothing. `/obj spike stop S1` ends one early, with what its notes
  held, and as abandoned when they held nothing.
  A spike whose session died is recorded as abandoned, and the next planner is given the code it left. One that had findings from an earlier
  turn keeps them instead: stopped, it ends with them, and after its session died it waits on.
  One whose turn was over when its session ended, with only its cleanup cut off, ends as that
  turn did. Nothing that still works in the worktree of a session that died is ended for you,
  since it may be yours: the worktree stays, Orca names the process, and once that is gone the
  next spike or an archive saves the code and removes it.
- A decision or a design point can name the spikes it rests on (`evidence: ["S1"]`). Evidence is
  shown in `spec.md` and `decisions.md`. It binds nothing, and changing it neither forces a
  replan nor a new final acceptance. Only what the agent that builds decided by itself becomes yours
  with the first thing you change of it, and is judged again as that.
- What a cited spike found reaches the build, as reference. The planner and the plan's reviewer
  read the spikes the design and the decisions cite: the findings, your feedback and
  judgement, what the code fakes, and the ref of the code. A spike sets no requirement and no
  design for them either, but what it found about how to measure is evidence that the plan's
  acceptance goes by. The implementer of a phase reads
  those behind the design points and decisions that phase cites, and is told to write the real
  thing anew: the spec decides, and where a spike differs the spec is right. The code reviewer
  of that phase gets what the spikes faked, to check that none of it was built in as if it
  were real. A phase reads them as they were when its attempt began; a plan that waits for
  your approval is out of date once a spike it was made with reads otherwise.
- Its scratch worktree, like Orca's other temporary checkouts, is named `orca..<kind>-…`.
  `/git worktree` and the `g` view do not list those; name one in full to switch to it or remove it.
- The digest and the `o` view list the objective's spikes, and say which waits for you
  (`S2 waits for you`). It runs on the `spike` row, or on the model, harness and thinking level
  you name for it ("have astra do it"), which hold for its later turns too, where you may change
  one of them alone, and are shown with
  it. What is not offered is refused, with what is. An investigation and the research take the same.

**Smaller scope, always.** Ambiguity resolves to the narrower reading that still meets every
requirement; a requirement is never dropped. This rule is fixed in the planner's, implementer's
and reviewer's prompts, and the reviewer does not count that reading as a defect. When
the reading an implementer chose changes behavior, it is recorded as a decided decision
(`source: P3 (smaller scope)`). That way it shows in the digest and can be overturned. What an
implementer cannot settle that way, because a wrong guess would make its work wrong, it asks the
objective's conversation (see *What a build decides by itself* below).

### How a phase is built

The implementer starts from the approved goal, interfaces, files, decisions and acceptance
commands. Orca stages the candidate before checking it. Each phase gets the repository's
phase checks, its own acceptance commands and independent review. One implementer session
stays open for the whole phase: each round's findings, failed checks, what was decided on them, the
answers to its questions, and a commit hook's refusal go to it as a further turn, while every review
is a fresh agent. The implementer writes the commit message too, after looking up what your repository
asks of one, and the reviewer holds it to those rules while it can still be changed: one that breaks a
rule blocks the phase as wrong code does, and what no rule says is no finding. No review
follows the one pass over findings that block nothing, for the message as for the code. One recording holds all of the session's turns. After a crash, a reload or a
failed turn a new session takes over from a brief of the phase, its open findings and the
work in the tree. An implementation that was cut off, by whatever, is finished that way before
anything is checked or reviewed.

A phase that is set aside waits on an open decision, and the build goes on with every phase that does
not depend on it. When only those that wait are left, the build ends and says which phase was set
aside, why, and what waits for it. Final acceptance waits too.

- Its work is kept as one commit on `refs/orca/<objective key>/<phase>` (`-2` and so on when it is set
  aside again), and the decision names it. `git show <ref>` shows it. What was staged and is
  neither in that commit nor in the one before it is on `<ref>-staged`. The branch does not move, and
  the worktree goes back to where the phase began.
- Files that git ignores are not in that commit and stay in the worktree. Those that only the phase's
  own `.gitignore` had ignored show up as untracked then, and no other phase starts before you moved
  or removed them.
- When the work cannot be kept whole, or something else changed the files meanwhile, nothing is
  moved: the build ends and says what is wrong.
- After you decide, `/obj start` goes on with the phase. Its implementer gets the answer, and the
  work back in the worktree where it still fits the branch. Otherwise it starts clean and is told of
  the ref. When the contract changed, `/obj start` plans again, and the phase starts clean. A phase
  that is in progress goes on before either.
- Orca never removes such a ref, also not in an archive: `git update-ref -d <ref>` does.

**What a build decides by itself.** You approved the plan, so nothing waits for you after that. The
objective's conversation, the model you discussed it with, decides:

- how a phase goes on that cannot simply go on: one more repair, declining a finding, carrying on with
  a red check for this phase, accepting one that is red at the base too, committing with findings
  open, or setting the phase aside. A red check that is carried and a finding left open make the
  deliverable unverified, until a final acceptance passes and, for a finding, says that it is gone;
- what the agent that builds asks, from the spec, the decisions and what was said. Where those do not
  say, it takes the smaller scope.

When it has not decided after five minutes, or its turn ends without a decision, a default does: repair
while a round is left, else whatever goes on without passing over a project check that went red with
the phase, else set the phase aside.

*What it never does:* get around a commit hook, accept a check as red at the base without the proof,
change your spec, or publish. What needs something only you have, a secret or an
account, it leaves out, and says so.

*Where you read it:* the chat counts each decision as it is made, in the row of the build's finished
phases (`P1–P5 done · 4 decided`), which has each of them whole when opened (`ctrl+o`); what the
agent that builds read into the plan by itself is among them. That agent is shown what it decided in
the phase already, so that it need not list it again, and what it decides otherwise later takes the place of
the earlier one: only the later one is told and judged by, and `decisions.md` keeps both. The last
message of a build starts with what it came to (`Finished`, `Finished, not verified: 1 defect and 1
red check`, `Stopped: P3 set aside`), and opened it has what is not verified and what was decided
for you, what changes behavior first. One more round of fixes is only counted. The model's reply
after a build names the few decisions that you would notice first in the product, in plain words,
and counts the others. A decision changes behavior only where the product then does something else
than the spec or the plan you approved say; leaving something as it was is none. The report opens
with the same list under **Decided for you**, with why, what was not chosen and the commit it went
into. `/obj status` and the `o` view have it too, and mark what an earlier build decided.

*How you change it:* write in the objective's conversation what you want instead, such as "D7: keep
the old name". That is recorded at once, and the decision is yours. A phase in progress goes on as it
began. What is built already changes by a correction phase, which the conversation proposes when you
next write there once the build is over, or by a new plan when it changes more. You can have the build stop after its phase
first.

Stopping a build, or quitting Pi, ends a decision that waits, and the build asks for it anew when you
resume. A plan that waits is asked about again once the build is over. When the worktree differs from
what was checked and reviewed, nothing is decided: put it back, and resume.

An attempt has at most five review rounds. After the last one the phase is committed, unverified when
something that blocks is open, or set aside: also when a hook refuses or rewrites that commit. A round whose tree is the one just reviewed runs the
checks again, but no second review unless there is something new to weigh, as another commit message
is. Where a finding of a review is declined and nothing else is open, the tree that was reviewed is
committed at once. What a repair refused to fix, and the decision agreed, goes to the next review. When a check fails again
after a repair, that is decided, and after a repair that changed no file, with the same checks still
red, no further one is offered. A decision that was made holds over a crash or a stop, and one that
was not is asked anew as the build resumes.
A phase that changes nothing is done if an earlier phase is and its checks and acceptance all pass.
A commit hook that rewrites the candidate requires fresh
review and checks, also when the build was stopped while the hook ran. Hooks stay enabled. When a hook leaves edits beside the commit of what was
reviewed, the phase is done, and the next one does not start before you commit or discard them.

When a check appears to be red at the base, Orca runs it in a separate checkout at the
commit where the branch and its trunk part and compares the evidence. Without one such commit (the
trunk is gone, say, or has the finished phases already) nothing is excused, and the decision says why. A baseline entry in `baseline.json` only excuses
a matching failure. A new failure or missing proof still gates the phase. Allowing a red
check for one phase leaves final acceptance responsible for it, and the deliverable unverified until
then, whatever the baseline says of that check.

Final acceptance runs on a clean committed tip, covering the repository checks, the plan's
final acceptance and all completed phases, including ad hoc and fix phases, but for those a
decision of yours dropped. A command that several of them ask for runs once, and its result counts for
all: the same executable with the same arguments, whether as it is or as the one plain command of a
shell's line (`make art-test` and `bash -c "make art-test"`), with the longest of their time limits.
The report and the verifier are told one run, with everybody who asked for it. A line that a shell
does more with (quotes, variables, `&&`) is only the same as itself. A check that is red
there, and does not fail the way the baseline accepted it to, is run once more on the same tree
before anything is made of it, since a display asleep or
a port taken is no fault of the delivery. Green the second time, it passed: the report says that
it passed only when run again and links what its first run printed, and a later acceptance never
leaves it out for that pass. Only a check that is red both times fails the acceptance, but for one that
an earlier acceptance found to be out of date, which is not run again. Then the
verifier inspects the result against the objective, its design points and decisions:

- An implementer records in its summary what it ran in the running product and what the
  product answered, where the work asks for such a look. The verifier is handed the summaries
  of every done phase's turns, but for a dropped one, marked as reported and not proven. A report may support what
  only a running product can show. What it says about the code is judged from the code.
- The verifier has a shell beside the reading tools, and no tool that edits. It does not repeat
  what a report records, unless that looks wrong or incomplete, and does not run the checks
  again. It reads the whole change, picks the riskiest cases that no report covers, and tries
  them in the running product where the project can be run. A project with nothing to run, or
  a product that does not start there, fails nothing by itself. Where a record is missing, it
  makes that one look itself, and a look that nobody could make fails no entry by itself.
- It is told to change nothing in the repository or in a tracker, and to leave nothing running.
  Orca ends what its commands left in the background, and compares the worktree afterwards.
  When the verifier changed it, Orca puts the checked version back and inspects once more: what
  a verifier said of a worktree it had changed is never taken, and the assessment that counts
  is then `final-appraisal-again.json` (`final-appraisal-rest-again.json` for the entries that
  were asked for once more). What is taken out, your own
  edits of that moment included, is kept on a ref under `refs/orca/<key>/`. A line in the chat and
  the objective's report name the files and say that they may be yours, how to see them and how to
  bring one back. Files that git ignores are not seen and
  stay. The build stops instead, as for any other changed candidate, the second time, when the
  branch moved or was left, and whenever what is there is more than plain changes to files
  made since the inspection began: git would not keep a file byte for byte (a clean filter,
  converted line ends), a `.gitignore` changed or a changed file is older than the inspection,
  something is staged, a merge or a rebase is under way, or a file is marked to be assumed
  unchanged or skipped.
- Its request begins with the spec, each entry once and whole, then the decisions and what each check
  came to. What is long is in files beside it, `loop/final/<attempt>/request/`: the phases with
  their acceptance, the plan, what the implementers reported and all that the checks printed.
- It gives a verdict on every requirement, design point and constraint. A long inspection may still lose
  part of the spec on the way. It reads the spec again in a file then, or says that it could not, which
  counts as no verdict and never as a failure. What it gave no verdict on is asked for once
  more, of a verifier that begins anew with the same request and judges those entries alone. What
  the first one judged stands.
- The stored assessment says of each verdict whether it came from reading or from running the
  product (`by` in `loop/final/<attempt>/verification/final-appraisal.json`, and in
  `final-appraisal-rest.json` for what was asked for once more), and the report
  marks what is open and was found by running it.

When it fails:

- For a red check, and for a requirement, design point or constraint that is not met and that a new
  commit could still put right, the build adds a fix phase, runs it and verifies again. It adds two at most, and none for what one of its fix phases was for
  already and did not resolve. When you start a build again it may add two more.
- Then it finishes, and the deliverable is unverified. The report lists all that is open, and the last
  message, `/obj status` and the `o` view say it too, each by what it is: wrong in the product, a red
  check, what could not be checked and why, what contradicts itself, and what no new commit can put right.
  What holds nothing back is a note.
- What a phase was committed with, by a decision to commit it anyway, is handed to each final
  inspection, which says of it whether it is gone. Once all of it is, and the acceptance passes, the
  deliverable is verified. What the inspection says nothing of stays open, and what is still there gets
  no fix phase by itself: add a phase for it, or start the build again once you repaired it.
- A conflict that only another spec resolves gets no fix phase, and neither does a red check of a phase
  that realizes an entry in the conflict. The rest is still repaired first.
- A commit message that breaks one of your rules is only reported: the deliverable can be verified all the
  same, also when a commit linter is red for that alone. So are two decisions that the build made by
  itself and that contradict each other: the later one holds, unless your own words say what the
  earlier one does.
- What no new commit can put right leaves the deliverable unverified, and gets no fix phase: something in
  an earlier commit, such as a secret, something that was done while building and is past, such as a
  command that no phase was to run, and a demand that nothing can meet any more. The report says what
  it is, and in which commits where it is in one. What comes of it is yours to decide: Orca rewrites
  no commit. While a red check proves the same entry, a fix phase is added all the same, and in doubt
  too.
- A red check that says nothing of the delivery gets no fix phase either: one that the machine did not
  let run, when something shows that, an acceptance command of a phase or the plan that a later
  decision made obsolete, and any check, your repository's too, that tests what a finished phase of the
  plan was to remove. The deliverable is not called verified for them, and the report says which it is.
  In doubt a red check counts against the delivery.
- When a fix phase finds nothing to change, the checks do not run again: the verifier looks once more at
  what was open, with what the phase reported, and a red command runs once more. What it says nothing
  of stays open, and so does, unasked, an entry that no new commit could put right.
- An entry that both inspections gave no verdict on is reported as not judged. The deliverable is then
  unverified, and no fix phase is added for it, since there is nothing in it to repair. `/obj start`
  verifies again.
- What is met in another way than the spec's words say, with nothing lost, or differs in wording,
  naming or place alone, fails nothing. It is a follow-up in the report, with the reason. In doubt it
  counts as not met. A red check is never one.

A final check with `paths` is not run when what it reads is the same as at the commit the
objective's branch is built on, or as at a commit where the same command passed in an earlier final
acceptance of this objective. What it reads is the tree at its paths, and at a fixed list of root
manifests, lockfiles, task runner files and toolchain pins and `.github/workflows` (`CHECK_PROBES`
in `src/core/provision/setup.ts`). A dependency file that is not on that list belongs in the
check's `paths`. The paths are a reviewed assumption, not a proven one: a check that reads
something they do not name is left out wrongly. In every doubt it runs: a path that the branch
does not hold, git that does not answer, no sure base unless an earlier pass on the same inputs
is there, an entry in `checks.json` that is no longer as the build read it. It also runs when a
phase check runs the same line, or an acceptance command one that only looks the same, when it is known red at the base, and when
it was red before, in a final acceptance or as a phase was committed, until a later run of it is
green on what it reads now. A deliverable that is unverified for something else, as a missed
requirement or a commit message, makes no check run again. A check that is left out is neither
passed nor failed. The verifier is told so, and the report, the build's last message and
`/obj status` name it under "Not run", with the reason.
An acceptance command of the plan or of a phase that is the very same command as such a check goes
with it: both are left out, for what is known of the two together, or both run, once. Every other
acceptance command always runs.

A build that you had stop
after a phase, and an acceptance that `/git pr` started, leave a fix phase pending for `/obj start`. A
deliverable that a final acceptance left unverified is verified again once a later one passes. Read
the report in `.orca/pi/objectives/<key>/report.md` before delivery.

On an objective branch, the draft that `/git pr create` shows says how the deliverable was verified,
and so does the pull request's text. An unverified deliverable can go out as a draft, which says
so: that stays your decision, and no final acceptance is run for it. Ready publication
(`/git pr create --ready`, `/git pr ready`) requires a pass at that tip: where one is due it runs first,
which is said before it starts, and a failure may add a fix phase. A final acceptance passes the spec it
judged: after an edit to the outcome, requirements, non-goals, constraints or design, or a
change in which decisions are decided or what one decides (what Orca decided at a final acceptance
aside, until you change it), verification is pending again. A draft whose branch or objective
moved since it was shown opens nothing: `/git pr create` drafts it again.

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
  - final acceptance, also when `/git pr` starts it
  - the checks `/health setup` proves
  - a phase's commit, when the repository has a `pre-commit` hook, as a file or in Git's
    configuration
- These do not: `.orca/setup`, which
  [must be safe with several copies running](#worktree-provisioning-and-checks), and whatever an
  agent, a spike's included, or you run in a shell. Orca cannot hold those to it. The implementer
  is told that a command of its own may have met another build's.
- Waiting costs a check none of its timeout, and a phase none of its attempts or rounds. The
  objective's first row, the footer, the `o` view and `/obj status` say whose checks it waits
  for. `/obj stop now` ends the wait at once.
- When the Pi whose turn it is dies, the turn is free about 20 seconds later, when what its checks
  started is gone too. One that lives but is suspended keeps it, and the wait says
  `pid <n> does not answer`: resume or end that process, or raise **Checks at once** to go past it.
- A check whose processes cannot be ended fails its step and keeps the turn until they are gone. The
  same objective then waits for `an earlier run of its own that has not ended`.

### The `o` view

A screen in place of the chat with every objective of the repository, whoever runs it, archived ones
counted on the last row of the list. `o` opens it from normal mode and from any other view, in
the hub and inside an objective, where it is the way straight to another one. `esc` closes it and
leaves you in the conversation you were in, your draft untouched.

Each row has the title (`◆` marks the one you are in), what its session does, its
[state](#objective-states) and how many phases are done:

| The row says | Meaning |
|---|---|
| `! needs you: <question>` | it asked something and waits for the answer. A plan that waits shows here in any Pi, also when no session of the objective runs in it |
| `! needs you: <a line of its reply>` | its session finished a reply you have not seen, whether or not that asks anything, and nothing else of it runs. The line is the last one of the reply that asks something, and of that the sentence that does, else its last line, without Markdown's marks |
| `● building P2 of 5 review round 2` | a build runs: the phase, the stage and the review round, or `final acceptance`. You can still talk to it. `does not answer`: its Pi lives but gives no sign of life |
| `● building P2 of 5, waits for the checks of <title>` | another objective [runs its checks](#checks-of-parallel-builds), and this one is next or in line. Nothing is asked of you |
| `● building P2 of 5 review round 2, waits for the connection to the provider since <time>, tries again at <time>` | the model's provider is [out of reach or refuses to serve](#stopping-and-recovery). Nothing is asked of you |
| `● planning` | a planning pass runs. You can still talk to it |
| `● researching` | the research of a new objective runs |
| `● spike S1 runs`, `● 2 spikes run` | a turn of a spike runs, from the making of its worktree until what its agent left is settled, whether or not the model has the turn too. One that waits for your judgement runs no more: once nothing else of the objective runs, it needs you with the reply that tells of it, until you have read that |
| `● investigating` | an investigation or an audit runs beside the conversation, in a session of this Pi |
| `● working` | the model has the turn and none of the above runs, or a command of yours runs, which is named |
| `● starting`, `■ stopping` | its session comes up or goes down |
| `○ your turn: <a line of its reply>` | the same reply once you have been in and left, until its next turn |
| `○ waits for a prompt` | its session runs and does nothing: it has said nothing since it was opened, its last turn failed or was interrupted, or you are in it |
| `◇ in another Pi: …` | another Pi owns it; the row says which |
| `○ this conversation` | this Pi was started in its worktree |
| `✕ ended: …`, `✕ did not start: …` | why its session is gone |
| `· not running` | it has no session |

The first row inside an objective and the footer use the same words. Those that need you come first,
then what runs, then the rest by state. While the view is open no row moves: a change shows in its
place, a new objective comes last, and `r` sorts again. The cursor starts on the objective you are
in, else on the first. When the objective under it is gone, no key acts until you move it.

The status of the objective under the cursor is beside the list from 120 columns on, and below it on
a narrower screen. One too short for both has the list alone. From the top, it has:

- its open decisions: what waits for you comes first
- what it does now: its whole question, or why its session ended; the phase that is built, its stage,
  review round and time; the agents that run, each with what it did last; its spikes
- how its last build ended and what that decided for you
- its phases, and how many are done
- the last reply of its session, from the end when it is long
- its branch and how far that is behind, its tokens, and whether what it delivers is verified

What does not fit is left out from the end: `v` shows the details. It is read when the cursor rests
on a row and follows what changes, and the keys work on that row before it is there. An agent of
another Pi, or of a session in the background, shows the last step it finished.

The details of one are three boxes: its phases, its agents, and what is said of the objective as a
whole, beside the two lists from 120 columns on and under them on a narrower screen. They open
with the cursor on the phase that is built, and `tab` takes the keys to the agents and back. A
screen too short for all three has the two lists, and one shorter still the list the keys are in.

| Key | In the list | In the details of one |
|---|---|---|
| `enter` | go into it, starting its session when none runs | open the phase or the agent's transcript the cursor is on |
| `v` | show its details | |
| `i` | | go into it |
| `tab` / `shift+tab` | | the keys go to the agents, or back to the phases; in a transcript, the next and the previous agent |
| `X` | close its session (`/obj close`), unless something runs there. Offered only where this Pi runs one | the same |
| `A` | archive it (`/obj archive`) | the same |
| `c` | `/orca config` | the same |
| `t` / `ctrl+o` | | in a transcript: show or hide the thinking, open or close the tool rows |
| `esc` | close the view | back to the list; from a phase or a transcript, back to the details |

The keys that move, `r`, `?` and the letters that go to another view are
[the same in every mode](#a-modal-editor). What cannot be
read is said in its box, with `r` to read it again; the view never closes by itself.

### Stopping and recovery

`/obj start` requires a valid `.orca/checks.json` with a phase check. Use `/health setup` to
derive checks. Each agent runs in its own Pi process with restricted tools. These tools do
not provide an operating-system sandbox.

Agent stages and phase and final checks get two attempts for execution errors. A red result
goes to assessment. If execution fails twice, fix the cause and explicitly resume with
`/obj start` to grant that step two more attempts. It gets two as well when it was stopped or cut off
by a crash, whatever became of the attempts before. The attempt journal tracks this allowance.

A build does not end because the model's provider is out of reach. When an agent fails on a lost,
refused or timed out connection, a name that does not resolve, an overloaded provider, a server
error (5xx) or a rate limit (429), that is no attempt of its stage. The build waits and asks again:
after 15 seconds, then after twice as long each time, up to 5 minutes. After 150 waits in a row, some
12 hours, the failure counts as an attempt after all. Waits are counted, so a sleep of the machine
uses up none: the build goes on by itself once a laptop is awake and online again. Meanwhile it holds
up no other build. A login that cannot be refreshed between two phases is waited for in the same way,
which only the footer says. The objective's first row, the footer, the `o` view and `/obj status` say since
when it waits and when it asks again. `/obj stop now` ends the wait at once, and the next
`/obj start` asks again at once, with as many waits as ever.

On macOS a build keeps the machine from falling asleep while it works: it runs
`caffeinate -i -w <pid of its Pi>` from its start to its end, which holds off idle sleep, on
battery too, and goes with the build or with Pi, whichever ends first. It does not keep the display
on, and a closed lid still sleeps. Planning, a spike and an idle conversation hold nothing. Through
the 5-minute waits of an outage the build lets go of it, unless another build of that Pi works: the
shorter waits, some eight minutes in all, are waited out awake, so a provider that is gone for a
moment does not strand a build nobody watches, and one that is gone for hours does not keep a
laptop awake for nothing. `ORCA_AWAKE=0` in Pi's environment turns it off. On other systems Orca
does nothing of the kind.

- The implementer goes on in the conversation it had, when its process still runs. Otherwise a new one
  is told where the work stands, also when you stopped the build meanwhile. What is in the worktree
  stays.
- Some failures may pass soon or last: a quota or usage limit that does not say when it lifts, a 429
  without a reason, a login that could not be refreshed, a certificate or an address that was refused.
  Only eight of the waits in a row may be for these, some 25 minutes. After that they count as
  attempts.
- A usage limit that says when it lifts is waited for when that is within 30 minutes. A later one,
  billing, a model your plan does not include, refused credentials, an unknown model, a crash, an
  invalid answer and every failure Orca does not recognize count as attempts at once.

Reopening the objective alone grants nothing. Finish interrupted attempts from an older
contract with the build that created them before upgrading. A final acceptance whose
verifier an older Orca had asked in another way goes on with what its checks said, and asks
again. Where that verifier had already answered, the acceptance runs again from the start.

Records are never migrated. An objective whose records are of another record version than
this build reads is refused by name, whatever you ask of it: start it again with
`/obj new`. Its branch still exists, so describe the idea differently or remove the branch
first.

Checks receive a separate `ORCA_OUTPUT_DIR` under the attempt's evidence directory. Keep
reports there or use ignored caches. A changed HEAD, index, tracked file or visible untracked
file invalidates the candidate (after a phase's review or the final inspection, Orca first puts
the checked version back once, and keeps what it takes out on a ref the chat names). Inspect the named paths and preserve any work elsewhere,
restore the checked state, then run `/obj start`. Final acceptance also requires a clean tree:
with every phase done, `/obj start` is refused while there are uncommitted changes.

The executor holds the objective's lock and touches it every two seconds. If Pi dies abruptly:

- Every process it started stops within 5 seconds, because each runs behind a gate that watches
  Pi's pipe.
- `/obj status` shows the phase as `● interrupted` at once. About 15 seconds after Pi's last sign
  of life the `o` view does too, and the next start takes the lock over. The session's hold on its
  objective is recovered the same way. Until then a refusal says that the previous session ended
  and how long to wait.
- A journal line the crash cut short is ignored. The next write moves its bytes to a
  `*.torn-<time>` file beside the journal.

### Health

Any agent that notices a possible problem with how the work is run says so in one call and
carries on: Orca or a tool misbehaving, a build that stalls or repeats itself, a check that
cannot pass, the machine or a provider failing. A validator looks into it in the background
at once, finds the cause, and logs it when it is real. You decide later what to do with it.
Nothing here asks you anything, takes the input, or changes a build that runs.

- **Who signals.** The model of every session that loads Orca (the hub, an objective's
  session, a Pi in any other directory) has the `health_signal` tool: what it saw, where, and
  optionally its guess. It returns at once and nothing comes back to that session. A build's
  implementer and reviewer note the same in their reply, which Orca files when their turn
  ends. Orca files a signal itself when an agent fails although its provider is in reach,
  when a step of a build fails and is tried again, when a review is asked for the very
  tree the last one read, and when a setup script that looks current fails in a new worktree. A repeat of one of Orca's own only raises its count.
- **Who validates.** One Pi per repository: the hub, or whichever Pi you sit at when there is
  none. An objective's own session never does. The validator is a read-only agent on the
  `health` row, with a shell for its searches and five minutes. It works in a throwaway folder of copies:
  the objective's records, its chat and its agents' recordings, the chat of the session that
  signalled, `.orca/setup` and `.orca/checks.json`, the source of the Orca that runs, and on a Mac when the
  machine slept and woke, from 24 hours before the signal. Large files are copied as their head and
  tail. The folder is removed when the validation ends.
- **What it answers.** Confirmed, not a problem, could not tell, or too early. A signal that
  is too early is looked at once more when that objective's build has stopped, and that
  answer stands. A validation that fails by itself is tried once more a minute later. One
  that a `/reload` or a quit cut off runs again in the next session.
- **What you see.** Nothing in any chat. What a validator confirmed is open, and whatever is
  open is a row of the [notifications](#notifications-on-n) until it is fixed, marked done or
  dismissed; `h` shows all of it. That a signal was taken up, was too early, could not be told
  or is no problem is only in the list on `h`. The one `Health` row about a signal says that
  it could not be saved, so that nobody looks into it, in the chat that noted it.
- **Where it is kept.** A signal is a file in `<root>/.orca/pi/health/signals/`. A confirmed
  problem of the project, the machine or your own choices is an entry in
  `<root>/.orca/pi/health/entries/`. One of Orca itself goes to `~/.orca/improvements/entries/`,
  whatever project showed it. A directory without the bare layout keeps both under
  `~/.orca/health/<hash>/`. An entry holds the cause, where to fix it, the evidence, a
  suggested improvement and its rough size, the Orca that ran, and the noticer's guess, kept
  as a guess. A signal with the cause of an entry that exists is added to that entry, unless its
  validation names another fix: what fixes an entry never changes, so that one gets an entry
  of its own. What
  you decided about an entry is a file of its own beside them, in `marks/`. Nothing is
  written into a repository or sent anywhere. A record that another version of Orca wrote
  in an older format is not read, converted or removed: the list counts those.

Health says what is wrong; `/health` is how you fix it.

**What is wrong right now.** Beside the entries, the list holds what Orca works out from the
repository as it is, and stores nowhere:

- `.orca/checks.json` is missing, does not read, or has no check that gates a phase: no build
  can start. This is the one kind that stops a build, and it is on top.
- `.orca/checks.json` or `.orca/setup` drifted from what it was derived from. A
  change of Markdown (`.md`) alone never counts, a README's included. Checks that an older
  Orca made from a directory with Markdown in it may be listed for that once.
- `.orca/setup` is missing, or hand-written, so that nothing can tell when it is stale.
- A lock of an objective that an Orca from before the owner records left behind.

Such an issue goes by itself once it is fixed. While it is there it is among the
notifications, in every Pi of the repository; one that was dismissed stays away until it changes.

Orca also files a signal when `.orca/setup` looks current and yet fails or runs out of time
where a worktree is really provisioned. The validator reads the script too, and when the
script or the checks are the cause, the entry's fix is what `/health setup` does.

**The list, on `h`.** From normal mode `h` fills the screen with the list: what stops a build,
what warns, the open entries of this repository and those about Orca, the signals that wait
for their validator, and last, dimmed, what is done, hidden or was not confirmed. Its title
says how much is open and how much of it stops a build. After its state each row says whose the
item is to fix, in the words the [notifications](#notifications-on-n) have for it: `your
project`, `Orca itself`, `this machine` or `how Orca is used`. What Orca reads from the
repository (the setup, the checks, a lock) is your project's, and a signal that nobody confirmed
has a dash there: it is nobody's yet. Under 120 columns the column is there only while it
costs no title its end, and at any width only while the titles keep 24 columns beside it and no
two of them read alike for it; the box of the selected item says whose it is either way. That
second box says what is wrong with the selected item and what `f` would do about it, before you
press anything.

```
┌ Health · 4 open · 1 stops a build ───────────────────────────────────┐┌ No checks yet: a build cannot start ┐
│ › ! stops a build  your project  No checks yet: a build cannot start ││ ! stops a build · your project      │
│   ● warning        your project  An older Orca left a lock on…       ││                                     │
│   ● open           Orca itself   Orca waits a minute for nothing     ││ What is wrong                       │
│   ◌ being checked  –             Typecheck printed nothing           ││ .orca/checks.json is absent.        │
│   ✓ done           this machine  The registry is out of reach…       ││                                     │
│                                                                      ││ What happens when you press f       │
│ 8 saved records left out · /health status says why                   ││ Orca works out the setup script …   │
└──────────────────────────────────────────────────────────────────────┘└─────────────────────────────────────┘
 enter details · f remake setup and checks · x hide · s set up anew                         ? keys · esc close
```

| Key | What it does |
| --- | --- |
| `enter` | the item whole: its cause, the suggested fix and its size, what `f` does, the evidence, how often it was seen, the noticer's guess and whether it held, and last what names the report: its id, its dates, the Orca that ran |
| `f` | fix it: `/health fix <id>` |
| `d` | mark it done: `/health done <id>` |
| `x` | hide it: `/health dismiss <id>` |
| `u` | take that back: `/health reopen <id>` |
| `s` | work out the setup script and the checks anew, but for a script that is only out of date and still works: `/health setup`, whatever is listed |
| `r` | read everything again |
| `?` | the keys, and which Orca runs |
| `esc` | back from an item, and from the list, close |

The last row offers only what does something for the selected item: no `d` for what Orca
reads from the repository, only `u` for what is done or hidden, and nothing for a signal that
nobody confirmed, and no `f` or `s` inside an objective, where neither can start: the item says
that a fix starts from the hub. A key that is not offered does nothing. Hiding takes an item off what
is counted as open, and changes nothing else:
a hidden item that stops a build still stops it, and the list says so, in its title, on the
item's row and on its last line. Records that another version of Orca wrote, or that do not
read, are counted on the last line of the list.

The view decides nothing: each of those keys runs the command beside it, which you can type
as well. An entry that is done shows again, as seen again, when the same cause is noticed
after that. One that is dismissed stays so. A live issue cannot be marked done, since it
goes when it is fixed; dismissing it hides it as it is now, and it is back when its state
changes.

**A fix.** Every fix takes the same four steps: it proposes, it proves, you approve, it
applies. What they are depends on the item, and `enter` shows them:

- The setup or the checks, and an entry whose cause they are: the
  [deep pass](#worktree-provisioning-and-checks). The entry is marked done once something
  was installed.
- An entry about the project: a new objective, as `/obj new` makes one, with the cause, the
  evidence and the suggestion as its idea. Its research, plan and reviews prove it, you
  approve its plan, and its build applies it. The entry is marked done, with the objective's
  name, and shows again if the cause is seen after that.
- An entry about Orca: the fix shows the suggestion. Nothing here changes Orca; mark it
  done once your Orca has it.
- An entry about the machine or about how Orca is used: the fix shows what to do, and you
  mark it done. An old lock: it says what to remove, and it goes from the list with that.

No fix starts by itself, and nothing of health takes the input. What a fix asks (what it
could not work out, or whether to install what it proved) waits in the chat, and an ordinary
message of yours answers it. Inside an objective, `d`, `x` and `u` work as in the hub, and so
do `/health done`, `dismiss` and `reopen`. The status and a fix are the hub's to run: `esc`
goes there.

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

After worktree creation, provisioning places secrets and runs the script. A code review works
without the secrets. Their links are put back when it ends: a file that something made in the
place of one is moved into the build's directory, and the chat says where. Snapshots, used for
research and for a comparison with the base, and a spike's scratch worktree get setup without
secrets. Planning and audits read in the objective's own worktree, secrets included, whenever
that is exactly the commit they are about: their agents can read files and run commands there,
have no web tools, and are told to change nothing, to send nothing anywhere and to put no
credential in what they answer. What a test they run leaves in files git ignores stays, and changes
nothing of the plan; a change of any other file means that they begin again, in a snapshot. Only where
it is not (uncommitted work, another branch or commit, no worktree, or for an audit a build at
work: planning is refused beside one) do they get a snapshot too. Provisioning warnings appear
in the next agent's prompt.

A snapshot, for research, a comparison with the base, or a plan or an audit that could not read
in the objective's worktree, is removed however its work ends. An agent that changed the files there
is not believed: its work begins again in a new snapshot, once, and fails the second time.
One that could not be removed, or whose session died, is tried again before each later snapshot. It
stays while something works in it, a shell of yours too.

Setup must leave tracked files unchanged and the worktree clean. Run `/health setup`
when setup or checks drift from their sources; the [health list](#health) says when they do.

One at a time works the setup of a repository out, whichever Pi it runs in: while it does, another is
refused and says so.

`/health setup` begins with the script that is there. When it is out of date, or was written by
hand so that nobody can tell, Orca first runs it in a throwaway worktree at the trunk tip, with the
command it was tested with last, or else with the installed checks that gate a phase. Final checks
are never run for this. If it still works it is kept to the byte: only the comment lines at its
top, which say what it was made from and when it was tested, are written anew, the chat says so,
and you are asked nothing. A script that is a link to another file is never written this way. With
checks that are up to date the pass is over there, without an agent. Otherwise the agent works out
the checks alone, and says what it finds the script to lack. Checks that come out as the installed
ones, in the same order, are kept in the same way, unless one that the agent proposed beside them
failed: then you are asked, and told which was left out.

If the script fails, or nothing can tell whether it works, and whenever it is up to date or you said
what to change, the setup agent works out both, in a deep pass:

1. An agent that changes nothing reads the repository's own evidence: an existing setup script, the
   devcontainer, CI, lockfiles, package scripts, the README.
2. The extension proves each candidate in a throwaway worktree at the trunk tip: install, the
   repository's build or typecheck, and a clean-tree check, with at most two repair rounds.
3. Only a verified candidate is offered, as a diff against the installed script. Only your
   approval writes `.orca/setup`, with its provenance header.

Both files are yours to edit, and Orca keeps a copy of what it installed to know what you changed:

- The agent is told of your edits and to keep them, and never to add again what you removed.
  They stay known over every later install, until you approve a proposal that undoes one or
  take it back yourself.
- Orca compares the proposal with them itself. One that would undo an edit says so above
  everything else, and names each line and each check. It is still yours to approve.
- For a file that another tool or an older Orca installed, Orca cannot tell what you edited, and
  says that instead.
- `/health status` says when a file was edited since it was tested.
- Before an install replaces either file with another, the old one is copied to
  `<root>/.orca/pi/doctor/replaced/`, which keeps the newest 10 of each. The opened `Health` row of
  the install names the copy. Where one cannot be written, neither file is replaced.

The pass never writes into `.orca/secrets/`; its report names the files the install expects.

The same pass derives the repository's checks, `<root>/.orca/checks.json`. This file is also
machine-local and never committed. It holds a list of `{ id, run, timeout, gate }`, with the
sources the checks came from fingerprinted under `provenance`.

- Checks belong to the repository, not to an objective. `phase` checks gate every phase (each
  review round and every publication). `final` checks run only in final acceptance.
- A `final` check may say what it reads: `paths`, a list of files and directories from the
  repository's root, written out (no glob, no `.` or `..`, no trailing slash). Final acceptance
  then leaves it out where the objective changed none of them. A check without `paths` always
  runs, and a `phase` check may have none.
- Fine-grained ids beat one aggregate, because a failing check names itself in the evidence
  repair gets.
- Each check is proven in the provisioned throwaway worktree, the `phase` ones first, as a build
  runs them. It must exit 0 on the trunk, finish within its timeout (in seconds), run with stdin
  closed, and leave `git status` and the tracked bytes untouched. A check still failing after the
  repair rounds is left out and named in the report.
- The setup agent gives a `final` check `paths` only where it pays: the check is slow and
  reads a part of the repository. They are what the agent found the check to depend on, and in
  any doubt it gives none. Nothing proves them: Orca checks only how they are written and that
  the trunk holds them, and cannot tell whether the list is complete. You review them with the
  check, and a dependency that is missing lets a final acceptance leave out a check that the
  objective broke. The same holds for `paths` that you write by hand.
- Paths that are refused as written, or that the trunk does not hold, go back in the repair
  rounds, with why. A check whose paths are still refused after the last round is installed
  without `paths`, so it always runs, and the approval and the report say so, with the reason.
  The setup agent is told to keep your own `paths` in the installed file only where its own
  analysis supports them: in doubt it gives the check none, and its report says so.
- The approval shows both files, with the checks as a diff against the installed ones, each with
  what it reads, and says that Orca has not verified the paths to be complete. The agent's
  report says what it based them on. You can approve both files, or either one on its own. Where
  the script was kept, it shows the checks alone.

A phase still carries its own acceptance commands. The planner and the plan's review know these
checks, so a plan does not repeat them: a slow final check hidden in a longer command would run
again and again while other objectives wait. A phase that nothing but one of them can judge lists
it by itself, and it then runs no second time in the final acceptance.

## Theme

`themes/onedark.json` is Atom's One Dark in truecolor, for terminals that support it, and says
it is a dark theme. Select it with `/settings` or `"theme": "onedark"` in `settings.json`.

- It tints your messages and the boxes of other extensions' tools.
- It draws tool output in a lighter gray than comments (`#9da5b4`), so the output stays
  readable on its box.
- It draws `muted` text in `#7f848e` rather than the comment gray, so it still reads on a
  selected row.

Each of this package's modes has its own color, a One Dark hue the extension draws itself, so
the hues hold under any dark theme, this one or another. Under a light theme, where those hues
are too pale to read, each mode draws in a Pi key instead. Normal mode is green.

| Mode | Color | Under a light theme |
|---|---|---|
| insert (and the `User` rows) | blue | `mdLink` |
| discuss | cyan | `syntaxVariable` |
| cmd | red | `error` |
| shell | yellow | `warning` |
| git (and the `Git` rows) | orange | `syntaxString` |
| obj (and the `Obj`, `Hub` and `Orca` rows) | purple | `customMessageLabel` |
| agents | pink | `thinkingMedium` |
| notifications | the theme's `accent` | `accent` |
| pick | yellow | `warning` |
| no mode: the `Agent` and `Web` rows | pink | a dark pink |
| no mode: the `File`, `Read`, `Write`, `Shell`, `Skill` and `Rule` rows | blue-gray | a darker one |

In the chat only a row's label has its color, on no background; the band behind your own
messages is the theme's. Git's orange colors every branch name, in the
footer, the git view, and the `o` view. The command line draws a recognized command name in blue,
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
  picker, menu, layout, command, questions, state, theme, workflow, execution,
  provision, and notice. It also holds the modal editor and the footer, header, answers, mentions, rules, skills, and shell
  registrars, and the list of notifications, which whoever knows of something that waits registers with.
- `session/` holds what a session knows and says about each domain: the worktree and GitHub
  read models, `/git worktree`, `/git commit`, `/git pr`, the agents that failed, the model's web research and its agents,
  whether you are behind the current run, and which Orca runs.
- `workflows/orca` is the one workflow, with its subagent definitions under `agents/`.
- `modes/` holds the modes, which own no more than their view.

`src/index.ts` wires them in a fixed order; nothing is discovered at runtime. Each module is
consumed only through its `api.ts`. The rules are in [`AGENTS.md`](AGENTS.md). Tests live under
`tests/`, mirroring the source tree.

### Releasing

Bump `version` in `package.json` and the tag in [Install](#install), then push a `v*` tag. The
release workflow creates a GitHub Release for it. The tag is the ref that
`pi install git:github.com/miguelbacalhau/orca.pi@vX.Y.Z` resolves against.

## License

MIT — see [`LICENSE`](LICENSE).
