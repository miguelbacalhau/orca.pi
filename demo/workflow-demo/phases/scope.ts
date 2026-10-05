import { implementPhase } from "../../../src/core/workflow/api.ts";
import { scope } from "../contracts.ts";

/** How many files the demo reviews at most, so a run stays cheap. */
const MAX_FILES = 4;

/**
 * Lists the TypeScript files changed since `base`; when the branch has no
 * changes against it (the demo is usually run on `main` itself), the files
 * of the last commit instead, so there is always something to review.
 *
 * Every command gets the run's `cwd` and `signal`, so a `kill()` cancels a
 * git call still in flight.
 */
export default implementPhase(scope, async (p, { base }) => {
  const exec = (args: string[]) =>
    p.exec.exec("git", args, { cwd: p.cwd, signal: p.signal });

  let listing = await exec(["diff", "--name-only", `${base}...HEAD`]);
  if (listing.code === 0 && listing.stdout.trim() === "") {
    p.log(`no changes against ${base}; falling back to the last commit`);
    listing = await exec([
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      "HEAD",
    ]);
  }
  if (listing.code !== 0) {
    throw new Error(
      `git failed (exit ${listing.code}): ${listing.stderr.trim()}`,
    );
  }

  const files = listing.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".ts"))
    .slice(0, MAX_FILES);
  p.log(`reviewing ${files.length} file(s): ${files.join(", ") || "(none)"}`);
  return { files };
});
