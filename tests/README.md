Vitest suites for the repository, kept apart from the code they exercise. The
tree mirrors the source tree: `tests/core/<name>/` holds a core module's tests,
`tests/workflows/<name>/` an application workflow's tests, `tests/modes/<name>/` a
mode's, `tests/demo/<name>/` a demo harness's, and `tests/index.test.ts` pins the root
entry's wiring order. A test imports the code under test by relative path with
an explicit `.ts` extension (`../../../core/<name>/<file>.ts`). A module's own
tests sit inside its boundary and may import its internals directly; nothing
under `tests/` is part of the shipped extension.
