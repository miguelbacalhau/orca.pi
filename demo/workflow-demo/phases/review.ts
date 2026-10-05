import { spawnAgent } from "../../../src/core/subagents/api.ts";
import { batch, implementPhase } from "../../../src/core/workflow/api.ts";
import { spawnOptions } from "../../../src/session/agents/api.ts";
import { fileReviewer } from "../agent.ts";
import { review, reviewOutputSchema } from "../contracts.ts";

/** How many reviewer children run at once. */
const CONCURRENCY = 2;

/**
 * One schema'd child per file, a few at a time. `spawnAgent` is the plain
 * core API: the runner's spawn scope is what attributes each child to this
 * run and phase (see the `agent` lines in the journal and the `workflow`
 * field in each child's sidecar), and what `kill()` uses to take them down.
 * A child that fails or answers in the wrong shape contributes no findings
 * and is logged; it never fails the phase.
 */
export default implementPhase(review, async (p, { files }) => {
  const settled = await batch(
    files,
    { concurrency: CONCURRENCY, signal: p.signal },
    async (file) => {
      const result = await spawnAgent(spawnOptions(p.ctx), fileReviewer, {
        prompt: `Review the file ${file} and report your findings.`,
        cwd: p.cwd,
        outputSchema: reviewOutputSchema,
      }).wait();
      if (result.status !== "completed") {
        p.log(
          `${file}: reviewer ${result.status}${
            result.errorMessage === undefined ? "" : ` (${result.errorMessage})`
          }`,
        );
        return [];
      }
      p.log(`${file}: ${result.value.findings.length} finding(s)`);
      return result.value.findings;
    },
  );
  return {
    findings: settled.flatMap((entry) =>
      entry.status === "fulfilled" ? entry.value : [],
    ),
  };
});
