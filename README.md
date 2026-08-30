# orca.pi

A [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent) package repository: it ships
extensions, skills, prompts, and themes for Pi. Today it ships none of them — what is here is the
complete scaffolding (package manifest, typecheck, lint/format, tests, CI, release) so the first
extension can be dropped in and works immediately.

## Install

```
pi install git:github.com/miguelbacalhau/orca.pi@v0.1.0
```

## Adding an extension

One extension per subdirectory of `extensions/`:

- `extensions/<name>/index.ts` exports a default factory `(pi: ExtensionAPI) => void` that registers
  tools, commands, and event handlers.
- Tests are colocated next to the extension as `*.test.ts`.

A dropped-in extension is typechecked, linted, and test-collected with zero edits to `package.json`,
`tsconfig.json`, `biome.json`, `vitest.config.ts`, or any workflow file. The same holds for
`skills/`, `prompts/`, and `themes/` — each directory's `README.md` states what belongs in it.

## Local development

```
bun install
bun run ci      # typecheck + lint + test
bun run demo    # launch Pi with the picker demo harness loaded
```

This repository commits `.pi/extensions` as a relative symlink to `../extensions`, so running `pi`
at the repository root auto-discovers this repository's own extensions in place (approve the project
trust prompt, or pass `-a`, so Pi loads project-local resources). Edit an extension and run `/reload`
inside Pi to pick the change up without restarting.

## Releasing

Push a `v*` tag: the release workflow creates a GitHub Release for it, which is the ref that
`pi install git:github.com/miguelbacalhau/orca.pi@vX.Y.Z` resolves against.

MIT licensed — see `LICENSE`.
