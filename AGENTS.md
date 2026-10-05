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
- `src/core/<name>/` — core modules, one per subdirectory.
- `src/workflows/<name>/` — application workflows. Workflow policy belongs here, not in `core/`.
- `src/agents/<name>.ts` — reusable subagent definitions exporting `AgentDefinition`; they never
  import workflows or register anything with Pi.
- `src/modes/<name>/` — modal-editor modes, the layer above workflows. The substrate's own
  normal, insert, cmd, shell, and pick modes stay inside `core/modal`.
- `themes/` — the one package directory Pi auto-discovers.
- `demo/<name>/` — manual harnesses, loaded only by a `demo:<name>` script; never reached from
  the entry.
- `tests/` — Vitest suites mirroring `src/` without the `src` segment: `tests/core/<name>/`,
  `tests/workflows/<name>/`, `tests/modes/<name>/`, `tests/demo/<name>/`, and
  `tests/index.test.ts` for the entry. Nothing under `tests/` or `demo/` ships.

## Module boundaries

A core module is one of two kinds:

- A **registering module** registers something with Pi and has `core/<name>/index.ts`
  default-exporting a wiring function `(pi: ExtensionAPI) => void`, which the root entry imports
  and calls.
- A **pure library module** (`picker`, `menu`, `layout`, `command`, `state`, `workflow`,
  `execution`, `scheduler`, `integration`, `provision`, `subagents`, `notice`, `theme`) registers nothing
  and has no `index.ts`. Its value is its `api.ts`; any registration it offers, like
  `registerNotices`, runs only when its caller's wiring calls it.

Across a module boundary, a module is consumed only through its `api.ts`, by relative path with
an explicit `.ts` extension (`../<name>/api.ts` from inside `core/`, `../../core/<name>/api.ts`
from a workflow or mode, `../../src/core/<name>/api.ts` from a demo, `../../../src/core/<name>/…`
from a test). Never import `component.ts`, `store.ts`, `types.ts`,
`registry.ts`, or any other internal file across a boundary. The one exception is the root entry,
which imports wiring functions from `index.ts` files. Inside a module the boundary does not
apply: a module's own tests import its `index.ts` and internals directly.

Workflows consume core through `../../core/<name>/api.ts` and agents through
`../../agents/<name>.ts`. A mode imports `../../core/<name>/api.ts` and
`../../workflows/<name>/api.ts`; nothing under `core/`, `agents/`, or `workflows/`, tests
included, imports anything under `modes/`. A mode has no `api.ts` unless something outside it
consumes one. Workflows and modes that register with Pi follow the same `index.ts` wiring shape
as a registering core module.

## Wiring order

The root entry calls every wiring function explicitly, in a fixed order, and nothing discovers
`core/*`, `workflows/*`, or `modes/*` at runtime. Registering core modules go first, then
workflows, then modes, then `modal` last: its `session_start` wiring
adopts whatever editor factory is already in the slot as its delegation base, so anything that
installs an editor must be wired before it. `tests/index.test.ts` pins the exact call sequence
through a recording `pi` stub; extend it whenever a wiring line is added.

## Rules

- Adding a core module, workflow, or mode must require zero edits to `package.json`,
  `tsconfig.json`, `biome.json`, `vitest.config.ts`, or any other module. A registering module is
  one import-and-call line in `src/index.ts` plus the matching line in
  `tests/index.test.ts`; a pure library module touches the entry not at all. If a change seems
  to need a configuration edit, that is a bug in the configuration, not a reason to edit it ad hoc.
- A module that owns a `core/state` store populates it from a durable source (git, a file, pi's
  session) inside `session_start`, never only at import scope, and never treats the store as the
  sole home of a fact. Every session replacement — `/reload`, `/new`, `/resume`, `/fork`, a
  worktree switch — re-imports the extension and recreates every store at its initial value.
  A store may instead hold a deliberately non-durable pointer to durable facts, which its owner
  resets in `session_start`; Orca's run and preparation selection is the example.
  Three registries are deliberate exceptions, anchored on `globalThis` so they outlive the
  re-import: the modal registry, the modal pick queue, and `core/subagents`'s live agents. The
  live registry holds process state (running children and their in-memory transcripts), not
  facts; the durable record of a spawn stays its `.txt`/`.json` pair. The pick queue holds only
  questions still waiting for an answer, and a session that ends declines them.
- Never add `src`, `src/core`, `src/modes`, `src/workflows`, or any other directory to
  `pi.extensions`, and never point `.pi/extensions` at them. The `index.ts` files there are discovery-shaped: anything that
  makes Pi scan those directories loads `modal`, `git`, or `agents` as separate extensions
  again, re-seeding the modal registry or registering a second `g` or `a` mode.
- `.pi/extensions` is a committed relative symlink to `..` used for dogfooding: Pi finds the root
  `package.json` through it and loads `src/index.ts` as exactly one extension. Never add
  real files under `.pi/`; every tool config excludes that directory so files are not seen twice
  via the symlink.
- Demo scripts pass `--no-extensions` so a demo runs against exactly the harness, plus a
  registering module or mode loaded on its own with a further `-e src/core/<name>/index.ts` or
  `-e src/modes/<name>/index.ts` when the walk-through needs it. A mode needs the modal
  substrate too, loaded last with `-e src/core/modal/index.ts`, as the wiring order requires.
