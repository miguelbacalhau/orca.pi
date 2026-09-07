# subagents-demo

Demo harness and manual verification procedure for
[`core/subagents`](../../core/subagents). The `/subagents-demo`
command spawns one child agent through `spawnAgent()` and returns immediately,
so you can run `/agents` and watch the spawn's output file while the child is
still working; [`/subagents-demo-structured`](#structured-output-subagents-demo-structured)
spawns two schema'd children the same way. It is also the worked example future
consumers copy, in three ways:

- **The import convention.** The API is imported with a plain relative
  TypeScript import, `import { spawnAgent } from "../../core/subagents/api.ts"` —
  relative path, explicit `.ts` extension, and nothing but `api.ts` (never
  `runner.ts`, `store.ts`, or `types.ts`; `api.ts` re-exports every type,
  including `AgentDefinition`).
- **The definition model.** [`agent.ts`](./agent.ts) exports `repoScout`, a
  plain object satisfying `AgentDefinition`. There is no registry and nothing to
  register: consumers import the definition they want, so the import graph *is*
  the registry. `repoScout` deliberately sets no `model` and no `thinking`, so
  the spawn falls through to the parent session's values — the parent-session
  leg of the `opts` → `definition` → parent-session resolution chain.
- **The schema convention.** A structured spawn passes `outputSchema` in the
  spawn options and nothing else changes: the schema is a TypeBox type the
  consumer declares itself, with `Type` imported from the bare `typebox`
  package (`import { Type } from "typebox"` — a value import, never
  `@sinclair/typebox`). [`agent.ts`](./agent.ts) keeps `repoReportSchema` next
  to the `repoReporter` definition it describes, so an agent and its output
  contract travel together through the same import graph.

Every spawn leaves two files under `<project>/.pi/subagents/`: `<id>.txt`, the
human-readable transcription of the child's output, and `<id>.json`, the
metadata sidecar (name, description, pid, model, cwd, status, timestamps). Both
survive completion — the directory is the record of what ran.

## How to run

This directory lives outside the orca.pi extension — nothing in `demo/` is
reached from the root `index.ts`, and `demo/` is deliberately not a package
directory, keeping harness code out of the shipped extension surface. It is
loaded explicitly instead, which the `demo:subagents` script does for you. From
the repository root:

```
bun run demo:subagents
/subagents-demo
/agents
```

`bun run demo:subagents` expands to
`pi --tui-mode fullscreen --approve --no-extensions --no-session -e core/subagents/index.ts -e demo/subagents-demo/index.ts`.
`--approve` trusts project-local files for the run (without it Pi ignores them
and the command will not exist), `--no-extensions` skips extension discovery so
the repository's own orca.pi extension is not loaded, the first `-e` loads the
`subagents` core module on its own (it registers the `/agents` viewer this
walk-through uses), the second loads the harness, and `--no-session` keeps demo
runs out of your session history. The session holds exactly those two.
Unlike `demo:picker` there is **no `--offline`**: the point of this demo is a
real child process reaching a real model, which needs network and credentials.
Without credentials the child still spawns and still leaves a full trace — it
just fails fast (*Expected observations* 6); see
[Method](#method-how-to-reproduce-run-a-without-credentials) for pointing a real
`pi` child at a local stand-in model server so the whole walk-through, live tail
included, can be run without credentials.

Pi itself does not need to be installed globally — `bun run` puts the package's
own `node_modules/.bin/pi` on `PATH`, which is also how the *child* process
resolves the `pi` binary it is spawned as. Outside `bun run` (a globally
installed `pi`, or a direct invocation) the child still resolves through `PATH`;
when it cannot, the spawn fails cleanly with an error naming the binary rather
than crashing the parent session.

`/agents` is registered by the `subagents` core module, not by this demo, and it
is TUI-only: invoked in another mode it throws an error naming the actual mode.
`demo:subagents` makes it available by loading that module explicitly with
`-e core/subagents/index.ts`; without that flag (or the orca.pi extension loaded
through the `.pi/extensions` symlink in a trusted session) `/agents` does not
exist.

The `/subagents-demo` handler does **not** await the spawn. It reports the id
and the two file paths and returns, and the completion line arrives later from a
detached `wait()`. Progress is reported through `ctx.ui.notify` as one growing
transcript block: Pi replaces the previous notification while it is still the
last thing in the chat, so each message re-sends every earlier line instead of
overwriting it.

## Expected observations

1. **Spawn.** `/subagents-demo` notifies four lines immediately — the agent name
   and generated id, the `.txt` output path, the `.json` sidecar path, and an
   instruction to run `/agents` (with an equivalent `tail -f` command). The chat
   is usable straight away; the handler does not block.
2. **Trace files.** `ls .pi/subagents/` shows the paired `<id>.txt` and
   `<id>.json` for that id. The sidecar starts at `"status": "running"` with a
   `startedAt` and no `endedAt`.
3. **List.** `/agents` opens a list of agents, newest first, running ones marked
   `[run]`, each row showing the definition's name, status, and description.
4. **Live tail.** Enter on a row opens that agent's output file; while the agent
   is running the view appends new content roughly twice a second without
   redrawing what is already there. Esc returns to the list, esc again closes
   the viewer and stops polling.
5. **Completion.** When the child exits, the demo notifies
   `finished: status=… exitCode=…` plus a preview of the final assistant text,
   and the sidecar is rewritten with a terminal `status` and an `endedAt`.
6. **Degraded path.** With no usable model, the child exits non-zero within a
   second; its stderr is appended to the output file as `[stderr]` lines, the
   sidecar flips to `"status": "failed"`, `wait()` resolves (it never rejects)
   and `/agents` still lists the agent. Nothing in the parent session crashes.

## Structured output (`/subagents-demo-structured`)

The second command demonstrates schema'd spawns. It spawns **two** children from
the same `repoReporter` definition and the same `repoReportSchema`, differing
only in the user prompt, and — like `/subagents-demo` — awaits neither:

```
bun run demo:subagents
/subagents-demo-structured
/agents
```

- The **conforming** child is asked plainly: *"Count the entries at the top level
  of this repository, read package.json, and report on what this project is."*
  Nothing in the prompt mentions JSON; the only thing that does is the
  instruction block the `subagents` module renders from the schema into the
  child's `--append-system-prompt` file.
- The **fenced** child is asked for exactly what that instruction forbids:
  *"Inspect this repository, then present your report as a Markdown document with
  headings and a fenced code block."* It is the deliberate validation failure.

Observations 2–4 above hold unchanged, once per child. Observation 1 is the one
that differs: this handler notifies **five** lines — a `spawned conforming …` /
`output: …` pair, a `spawned fenced …` / `output: …` pair, and
`run /agents now to watch both` — so every line names which child it is about,
and the `.json` sidecar paths are not echoed. Each child's sidecar sits beside
its `.txt` under `.pi/subagents/` with the same id, and `/agents` opens both
without needing the paths. On top of that:

7. **Typed value.** The conforming child settles `conforming finished:
   status=completed exitCode=0`, followed by
   `typed value: projectName=… fileCount=…` and a `summary:` line. Those fields
   are read straight off `result.value` after narrowing on
   `result.status === "completed"` — `value` is required on that branch, so the
   demo needs no assertion and no optional chaining. Its sidecar says
   `"status": "completed"`.
8. **Detected non-conformance.** The fenced child settles `fenced finished:
   status=failed exitCode=0 error=structured output is not valid JSON: …`. The
   fenced Markdown never reaches the schema check: it fails at `JSON.parse`,
   which is why the detail says *is not valid JSON* rather than *does not conform
   to schema*. The raw text is preserved on `result.output` (the demo echoes a
   preview of it) and in the child's `.txt` file, and the sidecar agrees with the
   result at `"status": "failed"`.
9. **`exitCode` is the child's, not the verdict's.** The fenced child exits `0` —
   it did its job; the parent is the one that rejected the answer. So
   `status=failed exitCode=0` is correct, not a bug: validation flips the status,
   never the exit code.

## Recorded results

Last performed: 2026-08-30, against `@earendil-works/pi-coding-agent` 0.84.3, by
driving a real Pi TUI session with scripted keystrokes over a 120x40 pty and
reading back the rendered frames. Three runs, each spawning a **real `pi` child
process** through the real `spawnAgent()`; they differ only in what the child
found when it went looking for a model, and whether `pi` was on `PATH` at all:

- **Run A — real `pi` child, stand-in model server.** This machine has no
  provider credentials (`~/.pi/agent/auth.json` is `{}`), so the child was
  pointed at a local HTTP server speaking the `openai-completions` API instead
  of a hosted provider, via a throwaway `PI_CODING_AGENT_DIR` holding a
  `models.json` custom provider (see *Method*). The child is the ordinary
  `node_modules/.bin/pi`: it parsed the argv `spawnAgent()` built, loaded the
  demo agent's system prompt through `--append-system-prompt`, streamed
  `--mode json` events, and **executed its tool calls for real** against this
  repository (`bash ls -1`, `read package.json`, `read README.md` — the reads
  returned the actual file contents). Only the model's token stream is scripted;
  everything on either side of it is production code.
- **Run B — real `pi` child, no model at all.** Plain
  `bun run demo:subagents` with the normal `~/.pi/agent`: the child exits
  non-zero in ~0.4s because no model is configured. This is *Expected
  observations* 6.
- **Run C — `pi` not on `PATH`.** The parent was started from
  `node_modules/.bin/pi` by absolute path without `bun run`, so the child's
  `pi` lookup failed. This is the clean-degradation case from the spec.

**Which scenario was not verified: a child talking to a hosted provider.** No
credentials exist on this machine, so nobody observed a real model *choosing*
which files to read. Run A scripts those choices (the tool calls come from the
stand-in server) but runs everything else — argv, system prompt, agent loop,
tool execution, transcription, sidecar, viewer — as production code.

Run A, one spawn, id `20260830-134222-repo-scout-e9661d`:

| Scenario                     | Expected                                                                                    | Observed                                                                                                                                                                                                                                                | Status  |
| ---------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| 0 — demo loads               | `pi -e` loads the harness and `/subagents-demo` exists                                       | Startup banner listed `[Extensions] picker, subagents, subagents-demo`; `/subagents-demo` ran                                                                                                                                                            | pass    |
| 1 — spawn notification       | Four lines: id, output path, sidecar path, "run /agents now"; handler does not block         | `spawned "repo-scout" as 20260830-134222-repo-scout-e9661d`, then `output:  …/.pi/subagents/20260830-134222-repo-scout-e9661d.txt`, `sidecar: ….json`, `run /agents now to watch it live (or: tail -f ….txt)` — all four within 2s, chat usable at once   | pass    |
| 2 — trace files              | Paired `<id>.txt` and `<id>.json`; sidecar starts `running` with `startedAt`, no `endedAt`   | Both present 2s after the spawn; sidecar held `pid: 77873`, `model: "localmock/scout-1"`, `cwd` = repository root, `"status": "running"`, `startedAt: 2026-08-30T13:42:22.985Z`, no `endedAt`; `.txt` still 0 B                                           | pass    |
| 2b — child got the agent     | The definition's system prompt reaches the child via `--append-system-prompt`, the demo's prompt as the positional argument | The child's first model request carried `You are repo-scout, a read-only reconnaissance agent. Use your tools to actually read files before answering; never guess. Keep your final answer to 3-4 sentences.` appended to Pi's own system prompt, and the user message `List the top-level files in this repository, read package.json and README.md, then reply with a 3-4 sentence summary of what this project is.` | pass    |
| 3 — list while running       | `/agents` lists the agent newest-first with a `[run]` marker                                 | 2s after `/agents`: `→ [run] repo-scout (running)   Reads a few repository files and summarizes the project`                                                                                                                                             | pass    |
| 4 — live tail appends        | Enter opens the file; new content appends while the agent runs                               | Tail opened at t≈12s on an empty file (header only, 0 B); t≈17s showed `[tool] bash {"command":"ls -1"}` / `[tool done] bash` (49 B); t≈23s added `[tool] read {"path":"package.json"}` / `[tool done] read` (152 B); t≈28s added the `README.md` pair and the final assistant paragraph (467 B) — 0 → 2 → 4 → 7 lines, appended below what was already drawn | pass    |
| 4b — the tools really ran    | The child's tool calls execute against the real repository                                   | The `read package.json` result the child received was this repository's actual `package.json` (including the `demo:subagents` script line), and `read README.md` returned the real root README                                                            | pass    |
| 5 — completion               | Demo notifies `status=completed` with a preview; sidecar rewritten `completed` + `endedAt`   | `finished: status=completed exitCode=0` and `final output: orca.pi is a Pi Coding Agent package: package.json declares the pi manifest with extensions, prompts, skills and themes, …` — identical to the last line of the `.txt`; sidecar `"status": "completed"`, `endedAt: 2026-08-30T13:42:43.572Z` | pass    |
| 6 — list after completion    | Re-running `/agents` shows the terminal status, unmarked                                     | `→       repo-scout (completed)   Reads a few repository files and summarizes the project`                                                                                                                                                               | pass    |
| 7 — closing stops polling    | Esc returns to the list, esc again closes the viewer                                         | Esc returned to the list, esc closed the overlay; no further redraws followed                                                                                                                                                                           | pass    |
| 8 — hosted-provider run      | A credentialed child picks its own tool calls and writes its own answer                      | **Not verified** — no provider credentials on this machine                                                                                                                                                                                              | not run |

Run B, one spawn, id `20260830-134529-repo-scout-ea50a7` (`bun run demo:subagents`):

| Scenario                | Expected                                                                                  | Observed                                                                                                                                                                                                                                       | Status |
| ----------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 6 — degraded path       | Child exits non-zero, `[stderr]` in the output file, sidecar `failed`, nothing crashes      | `finished: status=failed exitCode=1` and `final output: (empty)` ~0.4s after the spawn; the `.txt` held exactly `[stderr] Error: Model "unknown/unknown" not found. Use --list-models to see available models.`; sidecar `pid: 78053`, `model: "unknown/unknown"`, `"status": "failed"`, `startedAt …:45:29.313Z`, `endedAt …:45:29.728Z`; `/agents` listed `repo-scout (failed)` unmarked and its tail showed the stderr line; the TUI stayed responsive | pass   |

Run C, one spawn, id `20260830-134008-repo-scout-2f190a` (parent started by
absolute path, so `node_modules/.bin` was not on `PATH`):

| Scenario                    | Expected                                                                          | Observed                                                                                                                                                                                                          | Status |
| --------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| 9 — `pi` binary unresolvable | The spawn fails with an error naming the binary; the parent session is unharmed     | `finished: status=failed exitCode=null error=failed to spawn "pi": spawn pi ENOENT`; the `.txt` held `[error] failed to spawn "pi": spawn pi ENOENT`; sidecar `pid: null`, `"status": "failed"`, `startedAt …:40:08.086Z`, `endedAt …:40:08.090Z`; `/agents` listed and opened it normally; the TUI stayed responsive | pass   |

Two honest notes from the runs:

- **The list and the tail header are a snapshot, the tail body is not.** In
  Run A the child completed while the tail was open: the new lines appeared, but
  the header still read `repo-scout — running`, and esc showed the list row
  still marked `[run]`. Re-running `/agents` showed `repo-scout (completed)`,
  unmarked (row 6). That is `viewer.ts`'s documented design — the agent list is
  read once when the command runs and only the opened output file is polled —
  not a stale sidecar: the sidecar on disk already said `completed`.
- **`ctx.model` is `unknown/unknown`, not absent, when no model is configured**
  (Run B), so the parent-session leg of the resolution chain passed
  `--model unknown/unknown` to the child and the sidecar recorded that string.
  The chain works as specified — it forwards whatever the parent reports; the
  `model: null` case needs a parent with no model at all.

Not observable on macOS: the child's argv cannot be read back from `ps`, because
Node sets the process title to `pi` and hides its arguments. Row 2b checks the
same thing from the other end — what the child actually did with the argv it was
given.

### Recorded results — structured

Last performed: 2026-08-31, against `@earendil-works/pi-coding-agent` 0.84.3,
same method as Run A (real `pi` children, stand-in model server, scripted
keystrokes over a 130x45 pty). **Run D — `/subagents-demo-structured`,** two real
children spawned in the same second: conforming
`20260831-175208-repo-reporter-3bf411`, fenced
`20260831-175208-repo-reporter-eff1b1`. Both executed `bash ls -1` against this
worktree for real; the stand-in server counted the lines of that real tool result
to fill `fileCount`, so the reported 15 is exactly what `ls -1` returned — the
worktree's 15 non-hidden top-level entries (14 tracked ones plus `node_modules`).
It is not the *total* entry count: `ls -1` omits dotfiles, and `ls -1A` counts 19
here (`.git`, `.github`, `.gitignore`, `.pi` as well). The number is honest about
the command the child ran, not about what the prompt loosely called "the entries
at the top level".

| Scenario                            | Expected                                                                                                   | Observed                                                                                                                                                                                                                                                                | Status  |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| D0 — demo loads both commands       | The harness registers `/subagents-demo` and `/subagents-demo-structured`                                    | Startup banner listed `[Extensions] menu, picker, subagents, subagents-demo`; `/subagents-demo-structured` ran                                                                                                                                                          | pass    |
| D1 — two spawns, no blocking        | Five lines naming both ids and both output paths, then "run /agents now to watch both"; handler returns at once | `spawned conforming "repo-reporter" as 20260831-175208-repo-reporter-3bf411` / `output: ….3bf411.txt` / `spawned fenced "repo-reporter" as 20260831-175208-repo-reporter-eff1b1` / `output: ….eff1b1.txt` / `run /agents now to watch both`, all within ~2s; chat usable | pass    |
| D2 — schema reached the child       | The child answers in bare JSON although its prompt never mentions JSON                                       | The conforming child's `.txt` ends with exactly `{"projectName":"orca.pi","fileCount":15,"summary":"A Pi Coding Agent package: extensions, skills, prompts and themes, with demo harnesses under demo/."}` — no prose, no fences                                          | pass    |
| D3 — conforming child, typed value  | `status=completed`, then `typed value: …` read off `result.value` after narrowing                            | `conforming finished: status=completed exitCode=0`, then `typed value: projectName=orca.pi fileCount=15` and `summary: A Pi Coding Agent package: extensions, skills, prompts and themes, with demo harnesses under demo/.`                                              | pass    |
| D4 — conforming sidecar             | Sidecar agrees with the result: `completed`                                                                  | `.3bf411.json`: `"status": "completed"`, `pid: 1374`, `model: "localmock/scout-1"`, `startedAt 17:52:08.310Z`, `endedAt 17:52:15.735Z`                                                                                                                                   | pass    |
| D5 — fenced child, typed failure    | `status=failed` with `errorMessage` starting `structured output is not valid JSON:`                          | `fenced finished: status=failed exitCode=0 error=structured output is not valid JSON: Unexpected token '#', "# Reposito"... is not valid JSON`                                                                                                                           | pass    |
| D6 — raw text preserved             | The rejected text survives on `result.output` and in the `.txt`                                              | `raw output preserved: # Repository report` followed by the ` ```json ` block in the notification; `.eff1b1.txt` holds the whole Markdown document, fences and all, after its `[tool]` lines                                                                             | pass    |
| D7 — failing sidecar agrees         | Validation failure flips the sidecar too, `exitCode` untouched                                               | `.eff1b1.json`: `"status": "failed"`, `pid: 1375`, `endedAt 17:52:15.872Z`, while the reported `exitCode` stayed the child's own `0`                                                                                                                                   | pass    |
| D8 — `/agents` lists both           | Both children appear with their terminal statuses                                                            | `→       repo-reporter (failed)    Inspects the repository and reports as structured JSON` above `repo-reporter (completed)  …`, newest first, neither marked `[run]`                                                                                                    | pass    |
| D9 — hosted-provider structured run | A credentialed model obeys (or disobeys) the schema instruction on its own                                   | **Not verified** — still no provider credentials on this machine; every JSON body in Run D came from the stand-in server                                                                                                                                                 | not run |

Two honest notes from Run D:

- **Both children finished in ~7.4s**, faster than the first `/agents` in the
  script, so nothing was observed with a `[run]` marker or tailed live in this
  run. Rows 3 and 4 of the plain walk-through already cover that behaviour and
  the structured path changes nothing about it.
- **The notification block is taller than its viewport.** Progress is one
  growing transcript (see above), and by the completion lines the earlier spawn
  lines had scrolled out of the visible area. They are not lost — that is the
  notification pane's height, not the reporter dropping lines — but expect to
  read the ids from the top of the transcript before the children finish.

### Method (how to reproduce Run A without credentials)

Give Pi a custom provider pointing at a local server, in a throwaway agent
directory so your own `~/.pi` is untouched:

```
mkdir -p /tmp/pi-standin/agent
cat > /tmp/pi-standin/agent/models.json <<'JSON'
{
  "providers": {
    "localmock": {
      "name": "Local Mock",
      "baseUrl": "http://127.0.0.1:8899/v1",
      "apiKey": "mock-key",
      "api": "openai-completions",
      "models": [{ "id": "scout-1", "contextWindow": 200000, "maxTokens": 4096 }]
    }
  }
}
JSON
```

Serve `POST /v1/chat/completions` from `127.0.0.1:8899` as an SSE stream of
OpenAI chat-completion chunks. Reply with a `tool_calls` delta for as long as
you want the agent to keep working — `bash {"command": "ls -1"}`, then
`read {"path": "package.json"}`, then `read {"path": "README.md"}` — and finally
with plain `content` deltas and `finish_reason: "stop"`. Pi executes each tool
call for real and sends the result back, so the number of `role: "tool"`
messages in the incoming request tells you which step you are on. Sleep a few
seconds before each reply so the output file grows slowly enough to watch.

Then run the demo against it:

```
PI_CODING_AGENT_DIR=/tmp/pi-standin/agent bun run demo:subagents \
  --model localmock/scout-1 --offline
```

`bun run` puts `node_modules/.bin` on `PATH` so the child resolves `pi`, and the
child inherits `PI_CODING_AGENT_DIR`, so it finds the same provider. Run
`/subagents-demo`, then `/agents`, open the row while it is marked `[run]`, and
watch. Run B is the same command with no `PI_CODING_AGENT_DIR` and no `--model`;
Run C starts the parent as `./node_modules/.bin/pi --approve --no-extensions
--no-session -e core/subagents/index.ts -e demo/subagents-demo/index.ts` so `pi`
is not on `PATH`.

**Run D (structured)** uses the same provider file and the same command, running
`/subagents-demo-structured` instead. Both children hit the server concurrently,
so the scenario has to be read off each request rather than kept as server
state: branch on the last `role: "user"` message. If it contains
`"Count the entries"`, script the conforming child; if it contains `"Markdown"`,
script the fenced one. Both get the same first reply — one `bash
{"command": "ls -1"}` tool call — and, once the request carries a `role: "tool"`
message, a final reply of `content` deltas plus `finish_reason: "stop"`:

- conforming: exactly `{"projectName":"orca.pi","fileCount":15,"summary":"…"}`,
  nothing before or after it;
- fenced: the same JSON wrapped in a `# Repository report` heading and a
  ` ```json ` fence.

Counting the lines of the real `ls -1` tool result to fill `fileCount` keeps the
scripted answer honest about the repository the child actually looked at. Driving
the TUI with `expect` needs one care: `expect` only logs bytes it reads, so a
bare `sleep` between keystrokes records nothing — wait with a loop of
short-timeout `expect` calls instead.

To re-record, repeat and replace the Observed/Status cells with what you
actually saw; never carry forward observations that were not made.

## Cleanup

Demo runs leave `<id>.txt` and `<id>.json` files under `.pi/subagents/` in the
directory the session was started from. Nothing garbage-collects them (no GC is
a deliberate non-goal — the directory is the record), and they are not covered
by `.gitignore`, so delete them yourself before committing:

```
rm -rf .pi/subagents
```
