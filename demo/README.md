Manual demo and verification harnesses, one per subdirectory. Not a Pi package
directory: nothing here is auto-discovered, so harness code never reaches the
shipped extension surface. Each has a `demo:<name>` script in `package.json`
that loads it explicitly with `pi -e demo/<name>/index.ts`.
