# AGENTS.md

Conventions for agents working in this repository.

## What this is

A Pi Coding Agent package repository whose one extension is the orca.pi extension. There is no
build step and no `dist/`: Pi loads the raw TypeScript directly via jiti, so TypeScript here is
typecheck-only (`tsc --noEmit`).

## Toolchain

bun installs dependencies and runs scripts:

- `bun run typecheck` — `tsc --noEmit`
- `bun run lint` — Biome check
- `bun run format` — Biome format, writing in place
- `bun run test` — Vitest on the Node runtime; passes with zero test files
- `bun run ci` — typecheck + lint + test, the same aggregate CI runs

## Commits

- Use Conventional Commits: `<type>(<optional scope>): <description>`, for example
  `feat(modal): add command completion` or `docs: update project defaults`.
- Do not add co-authors or `Co-Authored-By` trailers to commits.

## Layout

The root `index.ts` is the orca.pi extension's only entry; `package.json`'s `pi.extensions` names
that one file and nothing else. `core/` holds the extension's core modules, one per subdirectory.
`workflows/` holds application workflows, one per subdirectory; `agents/` holds reusable
subagent definitions, one per file; `modes/` holds modal-editor modes, one per subdirectory.
Workflow policy belongs in `workflows/`, not `core/`.
Agents export `AgentDefinition` objects and must not depend on workflows. Workflows consume
core primitives through `../../core/<name>/api.ts` and agents through `../../agents/<name>.ts`.
Modes are the layer above workflows: a mode imports `../../core/<name>/api.ts` and
`../../workflows/<name>/api.ts`, and nothing under `core/`, `agents/`, or `workflows/`, tests
included, imports anything under `modes/`. The substrate's own normal, insert, and cmd modes
stay inside `core/modal`.
Read each directory's `README.md` before adding to it. These are not Pi discovery directories.
`skills/`, `prompts/`, and `themes/` are the package directories Pi auto-discovers. Each of these
four directories holds a short `README.md` saying what belongs in it; read it before adding
anything. `plans/` holds implementation plans for changes that span more than one commit, one
Markdown file per plan, with its own `README.md`; a plan is deleted by the change that lands it.

A core module is one of two kinds:

- A **registering module** registers something with Pi (`subagents` registers `/agents`; `modal`
  registers the `session_start` handler that takes over the editor slot). It has
  `core/<name>/index.ts` default-exporting a wiring function `(pi: ExtensionAPI) => void`, which
  the root entry imports and calls.
- A **pure library module** (`picker`, `menu`, `command`) registers nothing and has no `index.ts` at all. Its
  value is its `api.ts`.

Every core module's functionality is consumed across a module boundary only through its `api.ts`,
by relative path with an explicit `.ts` extension: `../<name>/api.ts` from inside `core/`,
`../../core/<name>/api.ts` from a demo harness. The one exception is the root entry, which imports
a registering module's wiring function from `./core/<name>/index.ts`; no other file outside a
module imports that module's `index.ts`. Never import `component.ts`, `store.ts`, `types.ts`,
`registry.ts`, or any other internal file across a module boundary. Inside a module the boundary
does not apply: a module's own tests under `tests/core/<name>/` import its `index.ts` and its other
internals directly, which is how each wiring function is tested.

The root entry calls the wiring functions explicitly, in a fixed order — `subagents` first,
`modal` last — and nothing discovers `core/*` at runtime. The ordering rule: modules that only
register commands, tools, or handlers go first; the modal substrate goes last, because its
`session_start` wiring adopts whatever editor factory is already in the slot as its delegation
base, so any future module that installs an editor must be wired before it. `tests/index.test.ts` pins
the exact call sequence through a recording `pi` stub and must be extended whenever a wiring line
is added.

Registering application workflows follow the same explicit wiring convention at
`workflows/<name>/index.ts`, called by the root entry after their core dependencies and before
modal. Other callers use their `api.ts`; workflow tests may import their own internals.
Modes follow it too, at `modes/<name>/index.ts`: every mode is wired after every workflow and
directly before modal, so the root entry reads core modules, workflows, modes, then modal. A
mode has no `api.ts` unless something outside it consumes one; its tests may import its
internals.

Tests live under `tests/`, mirroring the source tree: `tests/core/<name>/*.test.ts` for a core
module, `tests/modes/<name>/*.test.ts` for a mode, `tests/demo/<name>/index.test.ts` for a demo
harness, and `tests/index.test.ts` for the root entry. A test file imports the code under test by relative path (`../../../core/<name>/<file>.ts`).
Workflow tests live under `tests/workflows/<name>/` and import `../../../workflows/<name>/<file>.ts`.
Nothing under `tests/` is part of the shipped extension.

`demo/` holds manual demo and verification harnesses, one per subdirectory. It is deliberately not
a package directory and is not reached from the root entry: nothing under it is part of the
orca.pi extension, so harness code stays out of the shipped surface. Each gets a `demo:<name>`
script in `package.json` that loads it explicitly with
`pi --no-extensions -e demo/<name>/index.ts`: `--no-extensions` keeps the repository's own
extension out of the session, so a demo runs against exactly the harness plus, when the walk-through
needs a registering module's commands, that module loaded on its own with a second
`-e core/<name>/index.ts`. `demo` aliases the default one. These scripts are developer convenience, not package configuration —
adding a core module still requires no `package.json` edit.

## Rules

- Formatting is Biome with 2-space indentation, repository-wide.
- A module that owns a `core/state` store populates it from a durable source (git, a file, pi's
  session) inside `session_start`, never only at import scope, and never treats the store as the
  sole home of a fact. Every session replacement — `/reload`, `/new`, `/resume`, `/fork`, a
  worktree switch — re-imports the extension and recreates every store at its initial value.
- Adding a core module or a mode must require zero edits to `package.json`, `tsconfig.json`,
  `biome.json`, `vitest.config.ts`, or any workflow file. A registering module or a mode is one
  import-and-call line in the root `index.ts` and nothing else (then extend
  `tests/index.test.ts`'s expected call log to match); a pure library module touches the entry
  not at all. If a change seems to need a configuration
  edit, that is a bug in the configuration, not a reason to edit it ad hoc.
- Never add `core`, `modes`, or any directory to `pi.extensions` in `package.json`, and never
  point `.pi/extensions` at `core/` or `modes/`. The registering `core/<name>/index.ts` and
  `modes/<name>/index.ts` files are still discovery-shaped: anything that makes Pi scan either
  directory loads `subagents`, `modal`, or `git` as separate extensions again, double-registering
  `/agents`, re-seeding the modal registry, or registering a second `g` mode.
- `.pi/extensions` is a committed relative symlink to `..` (the repository root) used for
  dogfooding: Pi finds the root `package.json` through it and loads the root `index.ts` as
  exactly one extension, without ever scanning the directory. Never add real files under `.pi/`;
  every tool config excludes that directory so files are not seen twice (or looped through) via
  the symlink.
