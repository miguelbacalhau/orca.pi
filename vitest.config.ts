import * as fs from "node:fs";
import * as path from "node:path";
import { defaultExclude, defineConfig } from "vitest/config";

const exclude = [...defaultExclude, "**/.pi/**"];

/**
 * Test files that take one worker too long, and how many shards each is cut
 * into. Vitest runs a file's tests one after the other, so a file is as slow
 * as their sum; a shard is the same file as a project of its own, which
 * registers every nth test (`tests/shard.ts`, whose `it` the file imports).
 * Naming the file on the command line runs all of its shards. A describe
 * may be left without a test in a shard, which `passWithNoTests` allows.
 */
const SHARDED: Record<string, number> = {
  "tests/workflows/orca/loop.test.ts": 12,
  "tests/workflows/orca/index.test.ts": 4,
  "tests/workflows/orca/check-slot.test.ts": 3,
  "tests/workflows/orca/objective-planning.test.ts": 3,
  "tests/workflows/orca/objective-owner.test.ts": 2,
  "tests/workflows/orca/objective-spike.test.ts": 3,
  "tests/workflows/orca/objective-launch.test.ts": 2,
  "tests/workflows/orca/doctor.test.ts": 2,
  "tests/workflows/orca/doctor-keep.test.ts": 2,
};

// With vitest's own `it`, every shard would run every test of the file.
for (const file of Object.keys(SHARDED)) {
  const source = fs.readFileSync(path.join(import.meta.dirname, file), "utf8");
  if (!/from "(\.\.\/)+shard\.ts"/.test(source))
    throw new Error(`${file} has shards but does not import tests/shard.ts`);
}

// A test asked for by its line (`vitest run <file>:<line>`) is in one shard
// only, and vitest fails every project that does not find it: no shards then.
const byLine = process.argv.some((arg) => /\.ts:\d+$/.test(arg));
const SHARDS = byLine ? {} : SHARDED;

export default defineConfig({
  test: {
    environment: "node",
    passWithNoTests: true,
    // A limit catches a test that hangs; it does not time one. Whole builds
    // with real git take seconds alone and several times that on a busy
    // machine, so no test or describe sets a lower one of its own. A wait
    // inside a test gives up sooner: see `tests/setup.ts`.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    globalSetup: ["tests/global-setup.ts"],
    setupFiles: ["tests/setup.ts", "tests/setup-hooks.ts"],
    exclude,
    // Transformed modules are kept under node_modules between runs, by their
    // content: a run of one file starts in half the time.
    experimental: { fsModuleCache: true },
    projects: [
      {
        extends: true,
        test: { exclude: [...exclude, ...Object.keys(SHARDS)] },
      },
      ...Object.entries(SHARDS).flatMap(([file, count]) =>
        Array.from({ length: count }, (_, i) => ({
          extends: true as const,
          test: {
            name: `${file.replace(/^.*\/|\.test\.ts$/g, "")} ${i + 1}/${count}`,
            include: [file],
            env: { ORCA_TEST_SHARD: `${i + 1}/${count}` },
          },
        })),
      ),
    ],
  },
});
