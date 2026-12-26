import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Asked before `/git worktree remove` removes the checkout at `path`. Throws to
 * refuse it; what it returns, if anything, is called once the removal is over.
 */
export type RemovalClaim = (
  ctx: ExtensionContext,
  path: string,
) => Promise<(() => void) | undefined>;

const claims = new Set<RemovalClaim>();

/**
 * Registers a claim; returns its unregistration. This is how a workflow that
 * works in a worktree keeps it from being removed without `session/worktrees`
 * importing the workflow. Like the pull request providers, claims live at
 * module scope and are registered again when the extension is wired again.
 */
export function registerRemovalClaim(claim: RemovalClaim): () => void {
  claims.add(claim);
  return () => {
    claims.delete(claim);
  };
}

/** Runs `remove`, the removal of the checkout at `path`, unless a claim refuses. */
export async function claimRemoval(
  ctx: ExtensionContext,
  path: string,
  remove: () => Promise<void>,
): Promise<void> {
  const releases: (() => void)[] = [];
  try {
    for (const claim of claims) {
      const release = await claim(ctx, path);
      if (release) releases.push(release);
    }
    await remove();
  } finally {
    for (const release of releases) release();
  }
}
