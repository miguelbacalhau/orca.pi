import * as path from "node:path";
import type { WorktreeEntry } from "./types.ts";

const BRANCH_PREFIX = "refs/heads/";

/**
 * Parses `git worktree list --porcelain` output. Records are blank-line
 * separated blocks of `key[ value]` lines; the bare repository's own record
 * (tagged `bare`) is dropped, since it is not a checkout anyone can switch
 * to. Pure, so it is unit-tested on fixed strings.
 */
export function parseWorktreeList(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  for (const block of output.split(/\n\s*\n/)) {
    const entry = parseBlock(block);
    if (entry !== undefined) {
      entries.push(entry);
    }
  }
  return entries;
}

function parseBlock(block: string): WorktreeEntry | undefined {
  let worktree: string | undefined;
  let head = "";
  let branch: string | undefined;
  let bare = false;
  let locked = false;
  let lockedReason: string | undefined;
  for (const line of block.split("\n")) {
    const trimmed = line.trimEnd();
    if (trimmed === "") continue;
    const space = trimmed.indexOf(" ");
    const key = space === -1 ? trimmed : trimmed.slice(0, space);
    const value = space === -1 ? undefined : trimmed.slice(space + 1);
    switch (key) {
      case "worktree":
        worktree = value;
        break;
      case "HEAD":
        head = value ?? "";
        break;
      case "branch":
        branch = value?.startsWith(BRANCH_PREFIX)
          ? value.slice(BRANCH_PREFIX.length)
          : value;
        break;
      case "bare":
        bare = true;
        break;
      case "locked":
        locked = true;
        lockedReason = value;
        break;
      default:
        // `detached`, `prunable`, and anything a newer git adds.
        break;
    }
  }
  if (worktree === undefined || bare) return undefined;
  return {
    path: worktree,
    name: path.basename(worktree),
    head,
    branch,
    locked,
    lockedReason,
  };
}

/** The directory name a branch gets under the root: `/` becomes `-`. */
export function slugForBranch(branch: string): string {
  return branch.replace(/\//g, "-");
}
