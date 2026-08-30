# AGENTS.md

Conventions for agents working in this repository.

## What this is

A Pi Coding Agent package repository. There is no build step and no `dist/`: Pi loads the raw
TypeScript directly via jiti, so TypeScript here is typecheck-only (`tsc --noEmit`).

## Toolchain

bun installs dependencies and runs scripts:

- `bun run typecheck` — `tsc --noEmit`
- `bun run lint` — Biome check
- `bun run format` — Biome format, writing in place
- `bun run test` — Vitest on the Node runtime; passes with zero test files
- `bun run ci` — typecheck + lint + test, the same aggregate CI runs

## Layout

`extensions/`, `skills/`, `prompts/`, and `themes/` are the package directories Pi auto-discovers.
Each holds a one-line `README.md` saying what belongs in it; read it before adding anything.

An extension is `extensions/<name>/index.ts` exporting a default factory `(pi: ExtensionAPI) => void`.
Tests are colocated `*.test.ts` files.

`demo/` holds manual demo and verification harnesses, one per subdirectory. It is deliberately not
a package directory: nothing under it is auto-discovered, so harness code stays out of the shipped
extension surface. Each gets a `demo:<name>` script in `package.json` that loads it explicitly with
`pi -e demo/<name>/index.ts`; `demo` aliases the default one. These scripts are developer
convenience, not package configuration — adding an extension still requires no `package.json` edit.

## Rules

- Formatting is Biome with 2-space indentation, repository-wide.
- Adding an extension must require zero edits to `package.json`, `tsconfig.json`, `biome.json`,
  `vitest.config.ts`, or any workflow file. If a change seems to need one, that is a bug in the
  configuration, not a reason to edit it ad hoc.
- `.pi/extensions` is a committed relative symlink to `../extensions` used for dogfooding. Never add
  real files under `.pi/`; every tool config excludes that directory so files are not seen twice
  through the symlink.
