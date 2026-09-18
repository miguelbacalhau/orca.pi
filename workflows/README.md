Application workflows, one per subdirectory. Workflows compose reusable primitives
through `core/<name>/api.ts` and import reusable agent definitions from `agents/`.
Keep application policy, contracts, persistence, and orchestration here, along with the
workflow's command UI: overlays, pickers, and notifications its commands and tools open. A
modal mode entered from normal mode is not a workflow's UI; it lives in `modes/`, which may
import a workflow's `api.ts` while no workflow imports a mode.

A workflow that registers commands, tools, or lifecycle handlers has an `index.ts`
wiring function called explicitly by the root extension entry, after its core
dependencies and before modal. Its public programmatic surface is `api.ts`.
Neither this directory nor `agents/` is scanned by Pi; do not add either to
`pi.extensions`. Tests mirror this layout under `tests/workflows/<name>/`.
