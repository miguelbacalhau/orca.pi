import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { spawnAgent } from "../../extensions/subagents/api.ts";
import { repoScout } from "./agent.ts";

const PROMPT =
  "List the top-level files in this repository, read package.json and " +
  "README.md, then reply with a 3-4 sentence summary of what this project is.";

/** How much of the child's final answer the completion notice echoes. */
const MAX_PREVIEW_CHARS = 400;

/**
 * Reports progress through `ctx.ui.notify`.
 *
 * A notification replaces the previous one while it is still the last thing in
 * the chat, so every message re-sends the whole transcript; otherwise the
 * asynchronous completion notice would erase the spawn's ids and the "run
 * /agents now" instruction it is meant to follow.
 */
function createReporter(ctx: ExtensionCommandContext): (line: string) => void {
  const lines: string[] = [];
  return (line: string): void => {
    lines.push(line);
    ctx.ui.notify(lines.join("\n"), "info");
  };
}

/** One-line rendering of a finished spawn, error message included when there is one. */
function describeResult(result: {
  status: string;
  exitCode: number | null;
  errorMessage?: string;
}): string {
  const error =
    result.errorMessage === undefined ? "" : ` error=${result.errorMessage}`;
  return `finished: status=${result.status} exitCode=${result.exitCode}${error}`;
}

export default function subagentsDemoExtension(pi: ExtensionAPI): void {
  pi.registerCommand("subagents-demo", {
    description:
      "Spawn a demo subagent via spawnAgent() and watch it with /agents",
    // Zero awaits on purpose: the handler spawns, reports where the trace
    // files are, and returns immediately so the user can open /agents and
    // watch the tail grow while the child is still running. Completion is
    // reported later from the detached `wait()`. (`async` only because
    // registerCommand types the handler as returning a promise.)
    handler: async (
      _args: string,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const report = createReporter(ctx);

      const handle = spawnAgent(ctx, repoScout, { prompt: PROMPT });
      report(`spawned "${repoScout.name}" as ${handle.id}`);
      report(`output:  ${handle.outputFile}`);
      report(`sidecar: ${handle.metadataFile}`);
      report(
        `run /agents now to watch it live (or: tail -f ${handle.outputFile})`,
      );

      void handle.wait().then((result) => {
        report(describeResult(result));
        if (result.output === "") {
          report("final output: (empty)");
          return;
        }
        const preview =
          result.output.length > MAX_PREVIEW_CHARS
            ? `${result.output.slice(0, MAX_PREVIEW_CHARS)}…`
            : result.output;
        report(`final output: ${preview}`);
      });
    },
  });
}
