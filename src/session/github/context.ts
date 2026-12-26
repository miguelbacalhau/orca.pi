import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Extra material `/git pr create` hands the drafting agent alongside the range:
 * a labelled markdown document, such as a workflow's report on the branch.
 */
export interface PullRequestContext {
  /** Where the document came from, in one short phrase. */
  label: string;
  /** The document itself, as markdown. */
  markdown: string;
  delivery?: {
    tip: string;
    verdict: string;
    verify?: () => Promise<void>;
    /** The key of the objective delivered, which the questions name. */
    objective?: string;
  };
}

/**
 * A provider's veto: the branch is not ready to publish, and `refusal` says
 * why in one line. `/git pr create` stops before drafting anything.
 */
export interface PullRequestRefusal {
  refusal: string;
}
export type PullRequestAnswer = PullRequestContext | PullRequestRefusal;
export function isRefusal(
  answer: PullRequestAnswer,
): answer is PullRequestRefusal {
  return "refusal" in answer;
}

/**
 * Answers `/git pr create` with context for the branch about to be published,
 * a refusal when the workflow that owns the branch says it is not ready, or
 * `undefined` when the provider has nothing for it. It is called with
 * the command's context, whose session history is where a workflow keeps
 * its selection, so a provider can find what the session currently points
 * at without this module knowing what that is.
 */
export type PullRequestContextProvider = (
  ctx: ExtensionContext,
  branch: string,
) => Promise<PullRequestAnswer | undefined>;

const providers = new Set<PullRequestContextProvider>();

/**
 * Registers a provider for `/git pr create`; returns its unregistration. This
 * is how a workflow that knows more about a branch than git does — Orca and
 * its run report — reaches the drafter without `session/github` importing
 * the workflow: the dependency points from `workflows/` into `session/`,
 * never back. Providers live at module scope, so a session replacement,
 * which re-imports every module, starts from none and the workflow
 * re-registers when it is wired again.
 */
export function registerPullRequestContext(
  provider: PullRequestContextProvider,
): () => void {
  providers.add(provider);
  return () => {
    providers.delete(provider);
  };
}

/**
 * Every provider's answer for `branch` (context or refusal), in
 * registration order, skipping the ones with nothing to say. A provider that throws is reported through
 * `onError` and skipped too: context is an aid to the draft, and a broken
 * source of it must not stop a pull request from opening.
 */
export async function pullRequestContext(
  ctx: ExtensionContext,
  branch: string,
  onError: (error: unknown) => void = () => {},
): Promise<PullRequestAnswer[]> {
  const found: PullRequestAnswer[] = [];
  for (const provider of providers) {
    try {
      const context = await provider(ctx, branch);
      if (context !== undefined) found.push(context);
    } catch (error) {
      onError(error);
    }
  }
  return found;
}
