Manual demo harnesses, one per subdirectory. Nothing here is part of the orca.pi
extension or reached from `src/index.ts`; each harness imports the module it
exercises through `../../src/core/<name>/api.ts` and is loaded explicitly by a
`demo:<name>` script in `package.json`, with `--no-extensions` so the session holds
exactly the harness. Every harness also has a test under `tests/demo/<name>/`.

| Script                | Then run              | Shows                                                                                                                                                 |
| --------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run demo:picker` | `/picker-demo`        | `core/picker`: single pick, multi-select, async source with loading state, cancellation, and a failing source.                                       |
| `bun run demo:menu`   | `/menu-demo`          | `core/menu`: a persisted settings menu over two properties plus the UI-free `getSetting`/`setSetting` round-trip on the same file.                    |
| `bun run demo:subagents` | `/subagents-demo`, `/subagents-demo-structured` | `core/subagents` and `modes/agents`: a plain spawn and two schema'd spawns; press `a` to watch them stream. Needs model access. |
| `bun run demo:workflow` | `/workflow-demo`    | `core/workflow`: a three-phase workflow (scope, review, typecheck gate) with contracts in one file and one implementation per file; `a` shows its children live. Needs model access. |
| `bun run demo:execution` | `/execution-demo`  | `core/scheduler`, `core/workflow` checkpoints, and `core/integration`: a graph builds, publishes, rejects, crashes after a ref update, and resumes. No model calls. |
| `bun run demo:viewer` | `/viewer-demo plan`, `spec`, `none`, `fill`, `room` | `core/modal`'s viewer: a document beside the chat and beside a room, with `p`, `s`, `j`/`k`, `J`/`K` and `esc` in normal mode. Needs 125 columns. No model calls. |
| `bun run demo:worktree` | `/worktree-demo`    | `session/worktrees` and `modes/git`: pi started at a scratch bare layout, then `/git`, `/git worktree`, `/git commit`, and `g` from there.                        |

`demo` aliases `demo:picker`. `demo:worktree` is a launcher, `bun demo/worktree-demo/launch.ts`,
rather than a `pi -e` line: pi reads its cwd once at startup and the worktree module acts on
where that is, so the launcher builds the scratch layout under the OS temp directory, starts pi
there, and deletes the scratch directory and its session files when pi exits.
