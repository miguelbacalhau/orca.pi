# workflow-demo

Demo harness and manual verification procedure for
[`core/workflow`](../../core/workflow). The `/workflow-demo` command runs a
three-phase workflow against this repository and returns immediately, so you can
run `/agents` while it is live. It is also the worked example future workflows
copy:

- **Contracts in one file.** [`contracts.ts`](./contracts.ts) declares the
  `Scope` and `Review` phases with `declarePhase(title, input, output)`: a title
  and two TypeBox schemas. It is the only module the workflow file and the phase
  files share.
- **One implementation per file.** [`phases/scope.ts`](./phases/scope.ts) and
  [`phases/review.ts`](./phases/review.ts) each default-export
  `implementPhase(contract, run)`. The body is typed by the contract: change a
  field in `contracts.ts` and the implementation stops compiling, not the run.
- **The workflow file sequences.** [`index.ts`](./index.ts) builds
  `reviewWorkflow` with `defineWorkflow`, listing the contracts under `phases`
  and calling `wf.phase(scopeImpl, args)`, `wf.phase(reviewImpl, scoped)`, and a
  `wf.gate("typecheck", …)` in plain TypeScript.
- **No wrapper around core.** The scope phase calls `p.pi.exec` and the review
  phase calls `spawnAgent` from `core/subagents/api.ts`, passing `p.cwd` and
  `p.signal` themselves. Attribution of the children to the run comes from the
  spawn scope the runner opens around each phase, not from a workflow-specific
  API.
- **Nothing discovered.** The workflow runs because this harness registers
  `/workflow-demo` and calls `runWorkflow` from its handler.
- **The workflow owns its logging surface.** `core/workflow` prints nothing:
  the runner never touches `ctx.ui`, and `wf.log` / `p.log` write to the
  journal only, so by default a run puts nothing in the chat. What the user
  sees is the starting command's decision. This demo's decision is
  [`widget.ts`](./widget.ts): a widget above the editor that tails the run's
  journal with `readJournal`, re-rendering as it grows and ending with the
  result. `/workflow-demo-hide` takes it down; the next run replaces it.

Every run leaves two files under `<project>/.pi/workflows/`: `<id>.jsonl`, the
journal (one JSON event per line: `run_start`, `phase_start`, `agent`, `log`,
`gate`, `phase_end`, `run_end`), and `<id>.json`, the sidecar (name, status,
current phase, declared phases, timestamps). Each reviewer child leaves its own
pair under `.pi/subagents/`, its sidecar stamped with
`"workflow": { "runId", "phase" }`.

## How to run

From the repository root:

```
bun run demo:workflow
/workflow-demo
/agents
```

`bun run demo:workflow` expands to
`pi --tui-mode fullscreen --approve --no-extensions --no-session -e core/subagents/index.ts -e demo/workflow-demo/index.ts`.
The first `-e` loads the `subagents` core module on its own so `/agents` exists;
the second loads the harness. There is no `--offline`: the review phase spawns
real `pi` children that need a model, exactly as the subagents demo does (see
its README for running against a local stand-in server without credentials).
`/workflow-demo <ref>` reviews the files changed against `<ref>`; with no
argument it uses `main`, and when there are no changes against it (the usual
case on `main` itself) the scope phase falls back to the files of the last
commit.

## Expected observations

1. **Start.** `/workflow-demo` writes nothing to the chat. A widget appears
   above the editor headed `review-demo <id> · running` with the journal's
   relative path on the second line. The chat is usable straight away.
2. **Journal grows.** The widget gains one line per journal event, roughly
   twice a second: `run started`, `phase Scope started`, the `[Scope]` log
   lines naming the files, `phase Scope completed`, `phase Review started`, and
   one `[Review] spawned file-reviewer as <id>` line per child. `tail -f
   .pi/workflows/<id>.jsonl` shows the same events as raw JSON lines.
3. **Attributed children.** `/agents` lists the `file-reviewer` children; each
   `.json` sidecar under `.pi/subagents/` carries `workflow.runId` equal to the
   run id and `workflow.phase` equal to `Review`.
4. **Gate.** After the review phase a `gate typecheck ok` line appears. A red
   typecheck shows `gate typecheck failed: …` instead, the header flips to
   `· failed`, and there is no result.
5. **Completion.** The header flips to `· completed`, the widget ends with
   `findings: N` and one `file:line [severity] summary` line per finding, the
   polling stops, and the sidecar carries a terminal `status` with an
   `endedAt`. The widget stays up until `/workflow-demo-hide` or the next run.
6. **Degraded path.** Without a usable model every child fails fast; the widget
   shows `[Review] <file>: reviewer failed (…)` per file, the run still
   completes through the gate with `findings: 0`, and nothing in the parent
   session crashes.

## Cleanup

Runs leave files under `.pi/workflows/` and `.pi/subagents/` in the directory
the session was started from. Nothing garbage-collects them, so delete them
yourself before committing:

```
rm -rf .pi/workflows .pi/subagents
```
