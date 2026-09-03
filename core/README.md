Core modules of the orca.pi extension, one per subdirectory. Not a Pi package
directory and never scanned by Pi: the root `index.ts` is the extension's only
entry and wires each registering module explicitly, in a fixed order. A module
that registers something with Pi has `core/<name>/index.ts` default-exporting
`(pi: ExtensionAPI) => void`; a pure library module has no `index.ts`. Either
kind is consumed only through `core/<name>/api.ts` (`../<name>/api.ts` from a
sibling module, `../../core/<name>/api.ts` from a demo harness).
