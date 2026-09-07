# worktree-demo

Demo harness and manual verification procedure for
[`core/worktree`](../../core/worktree): pi started at a bare repository's root
lands in the default worktree, and `/worktree`, `:wt`, and `/commit` move,
add, remove, merge, and commit from there. The harness also shows the
module's read model in use: its `session_start` hook draws a one-line status
under the editor from the snapshot `refreshWorktrees()` returns, importing
nothing but `../../core/worktree/api.ts`.

## How to run

```
bun run demo:worktree
/worktree-demo
```

Unlike the other demos this script is a launcher, `bun demo/worktree-demo/launch.ts`,
not a `pi -e` line: pi reads its cwd once at startup and the module acts on
where that is, so the launcher first builds a scratch layout under the OS temp
directory and then starts pi *there*:

```
<tmp>/orca-worktree-demo-XXXX/
  .bare/               the repository
  .git                 "gitdir: ./.bare"
  main/                default worktree (orca.defaultWorktree = main)
  feature-greeting/    feature/greeting, merges cleanly into main
  feature-clash/       feature/clash, conflicts with main on greeting.txt
```

pi runs with `--no-extensions` (the repository's own extension stays out) and
three explicit `-e` loads: `core/worktree/index.ts`, `core/modal/index.ts` for
the `:wt` alias, and this harness. Sessions are real, because the switch is a
session replacement, so they land under your normal `~/.pi/agent/sessions/`
partitioned by the scratch paths; when pi exits the launcher deletes the
scratch directory and every one of those session directories and prints what
it removed. Nothing else in `~/.pi` is touched. Auth is your usual auth, so
`/commit` without a message can draft through a subagent.

## Git mode

The harness also registers the `git` mode from the plan's UI notes, as a
prototype living here rather than in the module. Press `g` in normal mode:
the input region becomes a panel — worktrees on the left with the active one
highlighted and the default tagged, the active checkout's `git status` on the
right, its last ten commits below — and the mode box reads `GIT`. Keys:

- `j` / `k` move over the worktrees; `enter` dispatches `/worktree switch`
  for the highlighted one, `d` `/worktree default`, `x` `/worktree remove`,
  `m` `/worktree merge <highlighted> into <active>`, `c` `/commit`;
- `a` asks for a branch name and dispatches `/worktree add`;
- `r` re-reads the panel; `esc` returns to normal mode.

Every action pops back to normal mode first so the command's own
notifications and dialogs are visible. The panel is read when the mode opens
and on `r`, through a host the harness installs on a `globalThis` anchor at
each wiring: the modal registry outlives a worktree switch, so the mode
registered by the first evaluation keeps working in the re-imported instance.
The editor grows to the panel's height, which answers the open question in
the plan's notes: no `core/modal` change was needed.

## Expected observations

- Startup: the header says pi started, the footer's cwd ends in `/main`, and the
  line under the editor reads `⎇ main · default · 3 worktrees`. That is the
  startup switch: pi was launched at the bare root and moved itself.
- `g` opens the git mode with the cursor on `main`; `k` moves it to
  `feature-greeting` and `enter` switches there. `g` again in the new
  instance shows `Status (feature-greeting)`; `k` `k` onto `main` and `m`
  reports the conflict of merging `main` into `feature-greeting`
  (`! git merge --abort` clears it). `x` on the default is refused.
- `/worktree` opens the picker with `feature-greeting`, `feature-clash`, and
  `main` (marked `active` and `default`). Choosing `feature-greeting` shows
  "Switched to feature-greeting", the footer cwd changes, and the status line
  reads `⎇ feature-greeting · feature/greeting · default: main · 3 worktrees`.
- `:wt switch main` (from normal mode, `:` opens the command line) does the
  same switch back through the modal alias.
- `/worktree add topic/demo from main` creates `topic-demo/` and asks whether
  to switch; yes lands there with `4 worktrees` in the status line.
- `! echo note > note.txt` then `/commit chore: add note` reports the new
  commit; `/commit` alone drafts a message with a subagent and confirms first.
- `/worktree merge feature-greeting` reports "Merged feature-greeting into main";
  `/worktree merge feature-clash` reports the conflict in `greeting.txt` and
  leaves the merge in progress in `main` (`! git -C ../main merge --abort`).
- `/worktree remove` inside `topic-demo` first switches to `main`, then asks
  whether to delete `topic/demo`, and reports the removal.
- `/worktree default feature-greeting`, quit, and `bun run demo:worktree`
  again: the layout is rebuilt from scratch, so it lands in `main` again — the
  default is per repository and the repository is new. Set it inside one run
  and use `/worktree remove main` to see the "default worktree" refusal.
- On exit the launcher prints each removed session directory and the scratch
  root. That cleanup runs when pi exits normally (`:quit`, ctrl+c twice, ctrl+d);
  a killed pi leaves `orca-worktree-demo-*` behind under the OS temp directory
  and under `~/.pi/agent/sessions/`, safe to delete by hand.
