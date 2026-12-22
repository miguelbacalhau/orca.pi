/**
 * Orca's temporary checkouts: a spike's scratch worktree, a research, plan
 * or baseline snapshot, the doctor's throwaway. They sit beside the user's
 * worktrees, and their names say what they are, so navigation can leave
 * them out. The mark is the double dot: git refuses it in a branch name, so
 * no worktree named after a branch ever carries it.
 */
const SCRATCH_PREFIX = "orca..";

/** The directory name of a temporary checkout: `orca..<name>`. */
export function scratchName(name: string): string {
  return `${SCRATCH_PREFIX}${name}`;
}

/** Whether a worktree's directory name is a temporary checkout's. */
export function isScratchName(name: string): boolean {
  return name.startsWith(SCRATCH_PREFIX);
}
