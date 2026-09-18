Reusable core modules of the orca.pi extension, one per subdirectory. Application
workflows live under `workflows/`, with reusable agent definitions under `agents/`.
Core holds their shared primitives; views over those primitives, such as the git panel on
`g`, live in `modes/`. This is not a Pi package directory and is never
scanned by Pi: the root `index.ts` is the extension's only
entry and wires each registering module explicitly, in a fixed order. A module
that registers something with Pi has `core/<name>/index.ts` default-exporting
`(pi: ExtensionAPI) => void`; a pure library module has no `index.ts`. The root
entry is the only importer of a wiring `index.ts` from outside the module that
owns it; the module's own tests under `tests/core/<name>/` import it too. Everything else
consumes either kind only through `core/<name>/api.ts` (`../<name>/api.ts` from
a sibling module, `../../core/<name>/api.ts` from a demo harness).

`command` is a pure library module: `defineCommand` builds a verb-dispatching slash
command (`/name <verb> …`) with generated usage and argument completion, so that a
registering module or workflow declares its verbs once and gets dispatch, help,
and completion from the same table.
