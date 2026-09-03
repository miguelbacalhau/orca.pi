Manual demo and verification harnesses, one per subdirectory. Not a Pi package
directory and not part of the orca.pi extension: nothing here is reached from
the root `index.ts`, so harness code never reaches the shipped surface. Each
imports the core module it exercises through `../../core/<name>/api.ts` and has
a `demo:<name>` script in `package.json` that loads it explicitly with
`pi -e demo/<name>/index.ts`.
