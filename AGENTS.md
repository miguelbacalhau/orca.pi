# AGENTS.md

Rules for agents working in this repository. The human-facing overview is `README.md`.

## Toolchain

No build step and no `dist/`: Pi loads the TypeScript directly, so `tsc` is typecheck-only.
bun installs dependencies and runs scripts:

- `bun run typecheck` — `tsc --noEmit`
- `bun run lint` — Biome check
- `bun run format` — Biome format, writing in place
- `bun run test` — Vitest on the Node runtime
- `bun run ci` — typecheck + lint + test, the same aggregate CI runs

Formatting is Biome with 2-space indentation, repository-wide.

## Commits

- Use Conventional Commits: `<type>(<optional scope>): <description>`, for example
  `feat(modal): add command completion` or `docs: update project defaults`.
- Do not add co-authors or `Co-Authored-By` trailers to commits.

## Layout

- `src/` — everything that ships. `src/index.ts` is the extension's only entry; `package.json`'s
  `pi.extensions` names it and nothing else.
- `src/core/<name>/` — core modules, one per subdirectory: libraries with explicit inputs, plus
  the substrate and a few leaf registrars.
- `src/session/<domain>/` — the session layer: a domain's read model, its refresh, its voice in
  the chat, and its commands (`worktrees`, `github`, `agents`). State that lives as long as a
  session instance and that more than a mode reads belongs here.
- `src/workflows/<name>/` — application workflows. Workflow policy belongs here, not in `core/`.
- `src/agents/<name>.ts` — reusable subagent definitions exporting `AgentDefinition`; they never
  import sessions, workflows, or modes, or register anything with Pi.
- `src/modes/<name>/` — modal-editor modes, the presentation layer on top. A mode owns only view
  state. The substrate's own normal, insert, cmd, shell, and pick modes stay inside `core/modal`.
- `themes/` — the one package directory Pi auto-discovers.
- `demo/<name>/` — manual harnesses, loaded only by a `demo:<name>` script; never reached from
  the entry.
- `tests/` — Vitest suites mirroring `src/` without the `src` segment: `tests/core/<name>/`,
  `tests/session/<domain>/`, `tests/workflows/<name>/`, `tests/modes/<name>/`,
  `tests/demo/<name>/`, `tests/themes/` for the shipped themes (validated against the installed
  pi's theme schema), and `tests/index.test.ts` for the entry. Nothing under `tests/` or `demo/`
  ships.

## Layers

Imports point downward only: `core` ← `session` ← `workflows` ← `modes`. Each layer may import
any layer below it and none above; `agents/` is importable from `session/` and `workflows/`.
Nothing under `core/`, `session/`, `agents/`, or `workflows/`, tests included, imports anything
under `modes/`; nothing under `core/` imports `session/`, `workflows/`, or `agents/`.

1. **Core is pure in the sense of no hidden inputs, not of no I/O.** A core function receives
   everything it reads as an argument: an `Exec`, paths, commits, a snapshot, a `signal`, a
   session id. It never reads a store, never takes an `ExtensionContext` or an `ExtensionAPI`
   beyond the `Exec` capability, and never touches `ctx.ui`. UI libraries (`picker`, `menu`,
   `layout`, `subagents`' transcript view) may use pi's component types and theme. The
   process-state registries anchored on `globalThis` (see Rules) are the documented exceptions.
2. **`defineStore` is called only by** session modules (domain read models), workflows (their
   own runs), and modes (view state, if a mode ever needs a store).
3. **A store's owner is its only writer.** It exports a read-only view (`readonly(store)` from
   `core/state`: `get` and `subscribe`) plus named operations (`refreshWorktrees`, `setDefault`,
   `refreshIndex`, …). Consumers never call `set`; only the owner's own tests seed it.
4. **State lives at the lowest layer all its consumers can reach.** Mode-only state stays in the
   mode. Shared read models go in `session/`, organised by domain, not by screen.
5. **A session module fills its read model in `session_start`** from a durable source, or fills
   it lazily from one on first use when filling it costs too much per switch (`session/github`).

## Module boundaries

A core module is one of two kinds:

- A **registering module** registers something with Pi and has `core/<name>/index.ts`
  default-exporting a wiring function `(pi: ExtensionAPI) => void`, which the root entry imports
  and calls. These are the modal substrate (`modal`) and four leaf registrars that hold no read
  model (`footer`, `header`, `mentions`, `rules`).
- A **pure library module** (`picker`, `menu`, `layout`, `command`, `state`, `workflow`,
  `execution`, `scheduler`, `integration`, `provision`, `subagents`, `notice`, `theme`,
  `worktree`, `github`) registers nothing and has no `index.ts`. Its value is its `api.ts`; any
  registration it offers, like `registerNotices`, runs only when its caller's wiring calls it.

Across a module boundary, a module is consumed only through its `api.ts`, by relative path with
an explicit `.ts` extension (`../<name>/api.ts` from inside `core/` or between session modules,
`../../core/<name>/api.ts` or `../../session/<domain>/api.ts` from a session module, workflow,
or mode, `../../src/<layer>/<name>/api.ts` from a demo, `../../../src/<layer>/<name>/…` from a
test). Never import `component.ts`, `store.ts`, `types.ts`, `registry.ts`, or any other
internal file across a boundary. The one exception is the root entry, which imports wiring
functions from `index.ts` files. Inside a module the boundary does not apply: a module's own
tests import its `index.ts` and internals directly, and are the only code that may seed its
store.

Session modules and workflows consume agents through `../../agents/<name>.ts`. A mode imports
`../../core/<name>/api.ts`, `../../session/<domain>/api.ts`, and `../../workflows/<name>/api.ts`.
A mode has no `api.ts` unless something outside it consumes one. Session modules, workflows,
and modes that register with Pi follow the same `index.ts` wiring shape as a registering core
module.

## Wiring order

The root entry calls every wiring function explicitly, in a fixed order, and nothing discovers
`core/*`, `session/*`, `workflows/*`, or `modes/*` at runtime. Registering core modules go
first, then session modules, then workflows, then modes, then `modal` last: its `session_start`
wiring adopts whatever editor factory is already in the slot as its delegation base, so
anything that installs an editor must be wired before it. Within a pi event, handlers run in
wiring order, so a session module's `session_start` has filled its read model before a workflow
or mode reads it. `tests/index.test.ts` pins the exact call sequence through a recording `pi`
stub; extend it whenever a wiring line is added.

## Orca workflow

`src/workflows/orca/` is the one workflow; `README.md` describes it for users. Its unit of work
is the objective. It registers two commands, split by one rule: `/orca` is about the repository
(`init`, `doctor`, `config`), `/obj` is about an objective (`new`, `open`, `plan`, `loop`, `run`,
`stop`, `status`, `archive`); no verb belongs to both. The conversation tools work on the loaded
objective and are named `obj_*`. Where things live:

- Records: `objective.ts` (schemas, derived state, pure), `plan-validation.ts` (the planning
  gate's rules, pure), `documents.ts` (the Markdown, pure), `objective-store.ts` (the only
  writer of `.orca/pi/objectives/<key>/`: every write validates, journals, and re-renders the
  documents). Derived state is computed, never stored. `baseline.json` holds the checks a loop
  ruling accepted as red at the objective's base; entries are only added.
- Discussion: `objective-session.ts`, `objective-research.ts`, `objective-tools.ts`, and
  `conversation.md`, the instructions every context message carries; it names only tools that
  `index.ts` registers.
- Planning: `objective-planning.ts`; the planner agent is `agents/spec.ts` on the `spec` row.
- Executors: `loop.ts` (in the objective worktree) and `objective-run.ts` (the run controller,
  `controller.ts`, over a frozen `run-snapshot.ts`), both through `pipeline.ts` with the spec
  `objective-spec.ts` builds. One executor at a time per objective, under its executor lock.
  The loop ends on final acceptance: its regressions become a fix phase (`source: "verify"`),
  and only a pass or a failure the user accepted is journaled (`final-acceptance`); until then
  the derived state is `verify` and the next loop runs it again.
- Delivery and surfaces: `pull-request.ts`, `objective-archive.ts`, `objective-view.ts`,
  `status.ts`, `notice.ts`; the `o` view is the obj mode, `src/modes/obj/`.
- Repository setup: `doctor.ts` and `checks.ts` own `.orca/setup` and `.orca/checks.json`.

Runs from before objectives (no `objective` in their manifest) are read-only: listed, opened,
archived, never started or resumed. Recorded schemas keep the fields only they wrote (a brief's
`doubtRule` and `checkpoint`, the options' `setup` and `cleanup`, the `resolution-*` events) as
optional or readable, and nothing writes them. A loop attempt whose `contract.json` has no
`asks` began before its implementer and repair answered with a status (`needs_input`,
`infeasible`): it replays under `legacyChangeSchema` and `legacyRepairSchema`, whose `blockers`
are still a stop point. One whose `contract.json` has no `stall` began under the repair-round
limit: it keeps the `dispute`, `check` and `limit` stops and its re-reviewed polish round, so
its journaled rulings replay; an attempt since is braked by the stall rule
(`ReviewPolicy.stall`). Ambiguity resolves to the smaller scope
(`smallerScope` in `agents/instructions.ts`); there is no setting for it. Tests build legacy
runs with `legacyRun` and objective runs with `runFixture` (`tests/workflows/orca/fixture.ts`).

## Rules

- Adding a core module, session module, workflow, or mode must require zero edits to
  `package.json`, `tsconfig.json`, `biome.json`, `vitest.config.ts`, or any other module. A
  registering module is one import-and-call line in `src/index.ts` plus the matching line in
  `tests/index.test.ts`; a pure library module touches the entry not at all. If a change seems
  to need a configuration edit, that is a bug in the configuration, not a reason to edit it ad hoc.
- A store is never the sole home of a fact. Every session replacement — `/reload`, `/new`,
  `/resume`, `/fork`, a worktree switch — re-imports the extension and recreates every store at
  its initial value, which is why its owner fills it from git, a file, or pi's session (layer
  rule 5), never only at import scope. A store may instead hold a deliberately non-durable
  pointer to durable facts, which its owner resets in `session_start`; Orca's loaded objective
  is the example. Whoever changes what a read model mirrors calls its owner's refresh
  afterwards, in-process: an Orca loop or run never outlives the session instance that started
  it, so the closure it calls is always live.
- Process state that must outlive the re-import is anchored on `globalThis` under a
  `Symbol.for("orca.pi/…")` key, and only these: the modal registry, the modal pick queue, the
  modal alias dispatchers (one per alias, each a callable carrying the alias's verb table), the
  editor factory the substrate found in the slot, the git and obj mode hosts, and
  `core/subagents`'s live agents. None of them holds a fact:
  the live registry holds running children and their in-memory transcripts, whose durable record
  stays the `.txt`/`.json` pair; the pick queue holds only questions still waiting for an answer,
  and a session that ends declines them; a mode host holds the current instance's `pi`, which
  each `session_start` replaces.
- Never add `src`, `src/core`, `src/session`, `src/modes`, `src/workflows`, or any other
  directory to `pi.extensions`, and never point `.pi/extensions` at them. The `index.ts` files
  there are discovery-shaped: anything that makes Pi scan those directories loads `modal`,
  `git`, or `agents` as separate extensions again, re-seeding the modal registry or registering
  a second `g` or `a` mode.
- `.pi/extensions` is a committed relative symlink to `..` used for dogfooding: Pi finds the root
  `package.json` through it and loads `src/index.ts` as exactly one extension. Never add
  real files under `.pi/`; every tool config excludes that directory so files are not seen twice
  via the symlink.
- Demo scripts pass `--no-extensions` so a demo runs against exactly the harness, plus a
  registering module or mode loaded on its own with a further `-e src/core/<name>/index.ts`,
  `-e src/session/<domain>/index.ts`, or `-e src/modes/<name>/index.ts` when the walk-through
  needs it. A mode needs the modal substrate too, loaded last with `-e src/core/modal/index.ts`,
  as the wiring order requires.
