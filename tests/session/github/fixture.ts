/**
 * Resets the session's GitHub cache between tests. Not a test file: vitest
 * does not collect it. The stub `Exec` and the recorded payloads are core's,
 * in `tests/core/github/fixture.ts`.
 */
import {
  initialGithubState,
  store,
} from "../../../src/session/github/store.ts";

/** The `github` store as a fresh session has it. */
export function resetGithubStore(): void {
  store.set(initialGithubState());
}
