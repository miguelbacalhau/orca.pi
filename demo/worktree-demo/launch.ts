/**
 * Launcher for the worktree demo: `bun run demo:worktree`.
 *
 * The other demos load their harness into pi at the repository root. This
 * one cannot: the point of `session/worktrees` is where pi *starts* — at a bare
 * root, it lands in the default worktree — and pi reads its cwd once, at
 * startup. So this script builds a scratch bare-repo layout, starts pi
 * there with the worktree module, `/git`, git mode, the modal substrate, and the
 * harness loaded explicitly, and deletes the layout and its sessions again
 * when pi exits. The repository's own extension is not loaded. Each `-e` is a
 * load of its own with its own stores, so here `/git worktree` completes its
 * verbs and no worktree's name.
 */
import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupScratchRepo, createScratchRepo } from "./scratch.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(here, "..", "..");
const extension = (relative: string): string[] => [
  "-e",
  path.join(repository, relative),
];

const scratch = createScratchRepo();
console.log(`worktree demo: scratch layout at ${scratch.root}`);
console.log(
  "starting pi at the bare root; it should land in main. Run /worktree-demo.",
);

const child = spawn(
  path.join(repository, "node_modules", ".bin", "pi"),
  [
    "--tui-mode",
    "fullscreen",
    "--no-extensions",
    ...extension("src/session/worktrees/index.ts"),
    ...extension("src/session/git/index.ts"),
    ...extension("src/modes/git/index.ts"),
    ...extension("src/core/modal/index.ts"),
    ...extension("demo/worktree-demo/index.ts"),
  ],
  { cwd: scratch.root, stdio: "inherit" },
);

child.on("exit", (code) => {
  for (const removed of cleanupScratchRepo(scratch.root)) {
    console.log(`removed ${removed}`);
  }
  process.exit(code ?? 0);
});
