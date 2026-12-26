import type { CheckRollup, PullRequestDetail } from "../../core/github/api.ts";

/**
 * How many threads a default `unresolvedThreads` view leaves out, so a
 * surface can say what it is not showing rather than implying there is
 * nothing more.
 */
export function hiddenThreadCount(detail: PullRequestDetail): number {
  return detail.threads.filter(
    (thread) =>
      thread.isResolved ||
      thread.isOutdated ||
      thread.comments[0]?.isBot === true,
  ).length;
}

/**
 * The one-character verdict both `/git pr` and the git panel draw for a rollup.
 * `none` is a space rather than a mark: a pull request with no checks
 * configured should read as quiet, not as a third state to decode.
 */
export function checkGlyph(checks: CheckRollup): string {
  switch (checks) {
    case "passing":
      return "✓";
    case "failing":
      return "✕";
    case "pending":
      return "●";
    case "none":
      return " ";
  }
}
