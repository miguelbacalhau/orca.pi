Manual demo and verification harnesses, one per subdirectory. Not a Pi package
directory and not part of the orca.pi extension: nothing here is reached from
the root `index.ts`, so harness code never reaches the shipped surface. Each
imports the core module it exercises through `../../core/<name>/api.ts` and has
a `demo:<name>` script in `package.json` that loads it explicitly with
`pi -e demo/<name>/index.ts`.

The one exception is `worktree-demo`: its `demo:worktree` script runs a
launcher (`bun demo/worktree-demo/launch.ts`) that builds a scratch bare-repo
layout under the OS temp directory and starts pi *there*, because the module
under test acts on where pi starts; see its `README.md`.
