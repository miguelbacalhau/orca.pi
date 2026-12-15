import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { spawnAgent } from "../../src/core/subagents/api.ts";
import { refreshLogRoot, spawnOptions } from "../../src/session/agents/api.ts";
import { repoReporter, repoReportSchema, repoScout } from "./agent.ts";

const PROMPT =
  "List the top-level files in this repository, read package.json and " +
  "README.md, then reply with a 3-4 sentence summary of what this project is.";

/** Asks for the report plainly; the schema instruction does the rest. */
const CONFORMING_PROMPT =
  "Count the entries at the top level of this repository, read package.json, " +
  "and report on what this project is.";

/**
 * Asks for exactly what the schema instruction forbids. Fenced Markdown does
 * not survive `JSON.parse`, so this child is the demo's validation failure.
 */
const FENCED_PROMPT =
  "Inspect this repository, then present your report as a Markdown document " +
  "with headings and a fenced code block.";

/** How much of the child's final answer the completion notice echoes. */
const MAX_PREVIEW_CHARS = 400;

/**
 * Reports progress through `ctx.ui.notify`.
 *
 * A notification replaces the previous one while it is still the last thing in
 * the chat, so every message re-sends the whole transcript; otherwise the
 * asynchronous completion notice would erase the spawn's ids and the "press
 * a now" instruction it is meant to follow.
 */
function createReporter(ctx: ExtensionCommandContext): (line: string) => void {
  const lines: string[] = [];
  return (line: string): void => {
    lines.push(line);
    ctx.ui.notify(lines.join("\n"), "info");
  };
}

/** Truncates a child's final text to the length a notice is willing to echo. */
function preview(text: string): string {
  return text.length > MAX_PREVIEW_CHARS
    ? `${text.slice(0, MAX_PREVIEW_CHARS)}…`
    : text;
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
  // The demo loads without the session module that resolves the log root, so
  // it fills that read model itself: `spawnOptions` reads where the
  // repository's recordings go from it.
  pi.on("session_start", async (_event, ctx) => {
    await refreshLogRoot(pi, ctx.cwd);
  });
  pi.registerCommand("subagents-demo", {
    description:
      "Spawn a demo subagent via spawnAgent() and watch it with the a mode",
    // Zero awaits on purpose: the handler spawns, reports where the trace
    // files are, and returns immediately so the user can press a and watch
    // the transcript stream while the child is still running. Completion is
    // reported later from the detached `wait()`. (`async` only because
    // registerCommand types the handler as returning a promise.)
    handler: async (
      _args: string,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const report = createReporter(ctx);

      const handle = spawnAgent(spawnOptions(ctx), repoScout, {
        prompt: PROMPT,
      });
      report(`spawned "${repoScout.name}" as ${handle.id}`);
      report(`recording: ${handle.sessionFile}`);
      report(
        `press a now to watch it live (or: tail -f ${handle.sessionFile})`,
      );

      void handle.wait().then((result) => {
        report(describeResult(result));
        if (result.output === "") {
          report("final output: (empty)");
          return;
        }
        report(`final output: ${preview(result.output)}`);
      });
    },
  });

  pi.registerCommand("subagents-demo-structured", {
    description:
      "Spawn two schema'd subagents: one conforming, one validation-failing",
    // Same zero-await shape as the command above, for the same reason: both
    // children are reported as they finish, in whatever order that happens, so
    // every line names which of the two it is about.
    handler: async (
      _args: string,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const report = createReporter(ctx);

      const conforming = spawnAgent(spawnOptions(ctx), repoReporter, {
        prompt: CONFORMING_PROMPT,
        outputSchema: repoReportSchema,
      });
      report(`spawned conforming "${repoReporter.name}" as ${conforming.id}`);
      report(`  recording: ${conforming.sessionFile}`);

      const fenced = spawnAgent(spawnOptions(ctx), repoReporter, {
        prompt: FENCED_PROMPT,
        outputSchema: repoReportSchema,
      });
      report(`spawned fenced "${repoReporter.name}" as ${fenced.id}`);
      report(`  recording: ${fenced.sessionFile}`);
      report("press a now to watch both");

      void conforming.wait().then((result) => {
        report(`conforming ${describeResult(result)}`);
        if (result.status !== "completed") return;
        // `value` is required on the completed branch, so this is plain typed
        // field access — no assertion, no optional chaining.
        report(
          `  typed value: projectName=${result.value.projectName} ` +
            `fileCount=${result.value.fileCount}`,
        );
        report(`  summary: ${result.value.summary}`);
      });

      void fenced.wait().then((result) => {
        report(`fenced ${describeResult(result)}`);
        if (result.status === "completed") {
          report(
            "  unexpected: the child answered in conforming JSON despite the " +
              `prompt: ${JSON.stringify(result.value)}`,
          );
          return;
        }
        report(`  raw output preserved: ${preview(result.output)}`);
      });
    },
  });
}
