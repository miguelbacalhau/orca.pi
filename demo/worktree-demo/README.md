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
four explicit `-e` loads: `core/worktree/index.ts`, `modes/git/index.ts`, `core/modal/index.ts` for
the `:wt` alias, and this harness. Sessions are real, because the switch is a
session replacement, so they land under your normal `~/.pi/agent/sessions/`
partitioned by the scratch paths; when pi exits the launcher deletes the
scratch directory and every one of those session directories and prints what
it removed. Nothing else in `~/.pi` is touched. Auth is your usual auth, so
`/commit` without a message can draft through a subagent.

## Git mode

The launcher loads `modes/git`, the same git mode shipped by the root extension
and available through `bun run demo:full`. Press `g` in normal mode:
three bordered sections appear above the input, which stays visible with its
draft: Worktrees on the left,
Status above Log on the right. The titles use a distinct heading color. Status
and Log always describe the active checkout, even while another worktree is selected. Active and default
markers remain visible independently of selection: a colored `*` for active, and a
`default` badge. Worktree names use the text color; branches use the accent color.
The mode box reads `GIT`.

- The view opens without focus or a selected row, including on re-entry.
- `w` focuses Worktrees and selects the active checkout (the first row at the
  bare root). `j` / `k` or Down / Up then move with wraparound.
- With a row selected, `enter` dispatches `/worktree switch`, `d` sets default,
  `x` removes, and `m` dispatches `/worktree merge <selected> into <active>`.
- `a` asks for a branch name and adds a worktree, `c` commits the active checkout,
  and `r` re-reads the panel. These need no row selection.
- `esc` clears Worktrees focus and selection while staying in git mode; another
  `esc` returns to normal. Status and Log have no focus or navigation bindings.

Status preserves Git's two-column notation (including leading spaces, `AM`,
and rename paths), with semantic colors for each position and conflict pairs.
The view shows up to twelve status lines and ten commits. Refresh preserves the
selected path when it survives; if it disappears, use `w` or navigation to select
again. An unborn branch shows its status and “no commits”.

Every action pops back to normal mode first so the command's own
notifications and dialogs are visible. The panel is read when the mode opens
and on `r`, through a host `modes/git` installs on a `globalThis` anchor at
each interactive session start: the modal registry outlives a worktree switch, so the mode
registered by the first evaluation keeps working in the re-imported instance.
The panel occupies its own rows above the input; the `GIT` mode box stays beside
the input. Git keybindings remain active while the draft is visible.

## Expected observations

- Startup: the header says pi started, the footer's cwd ends in `/main`, and the
  line under the editor reads `⎇ main · default · 3 worktrees`. That is the
  startup switch: pi was launched at the bare root and moved itself.
- `g` opens git mode with no cursor. `w` selects `main`; `k` moves to
  `feature-greeting`. Status and Log still show `main`'s data. `esc` clears focus;
  `esc` again leaves. Reopen with `g`, then `w`, `k`, and `enter` to switch.
  `g` in the new instance shows the active checkout's status and no selection;
  `w`, `k`, `k` selects `main`, and `m` reports the conflict of merging `main`
  into `feature-greeting` (`! git merge --abort` clears it). `x` on the default
  is refused.
- At widths such as 80 and 120 columns, all three borders stay within the terminal
  width above the input, and selecting a worktree styles only its left-hand row. Narrow widths
  retain two columns with truncated content.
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
