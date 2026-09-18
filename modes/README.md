Modal-editor modes of the orca.pi extension, one per subdirectory. A mode is a view
entered from the modal substrate's normal mode (`modes/git` is `g`, `modes/orca` is `o`): it draws a panel,
handles its own keys, and hands work back to the session through commands and tools that
`core/` and `workflows/` already register (`modes/orca` sends `/orca list [id]` on `l` and
Enter, `/orca archive` on `a`, `/orca config` on `c`, and `/worktree switch` on an item's
Enter). A mode owns no command, tool, or store of its own.

Modes are the layer above `workflows/`. A mode may import `../../core/<name>/api.ts` and
`../../workflows/<name>/api.ts` (`modes/orca` reads the Orca workflow's records and its
`progress` store that way); nothing under `core/`, `agents/`, or `workflows/`, tests
included, imports anything under `modes/`. The substrate's own normal, insert, and cmd modes
stay inside `core/modal`: they are the editor, not views on it.

A mode module has the registering shape: `modes/<name>/index.ts` default-exports
`(pi: ExtensionAPI) => void`, registers the mode inside `session_start` through
`core/modal/api.ts`, and keeps the registered identity across `/reload` and worktree
switches (a `Symbol.for` anchor on the mode and on its host, refreshed in place rather than
registered twice). Internals split into `mode.ts` (state, keys, loading, host anchor) and
`panel.ts` (pure rendering). A mode has no `api.ts` unless something outside it consumes one.

The root `index.ts` calls each mode's wiring function explicitly, after every workflow and
before `modal`, so a mode is registered before the substrate installs its editor. This
directory is not a Pi discovery directory: never add it to `pi.extensions` or point
`.pi/extensions` at it. Tests mirror this layout under `tests/modes/<name>/`.
