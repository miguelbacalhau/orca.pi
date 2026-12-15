import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  defineWorkflow,
  runWorkflow,
  type WorkflowContext,
} from "../../src/core/workflow/api.ts";
import { refreshLogRoot } from "../../src/session/agents/api.ts";
import { review, scope } from "./contracts.ts";
import reviewImpl from "./phases/review.ts";
import scopeImpl from "./phases/scope.ts";
import { hideRun, watchRun } from "./widget.ts";

/**
 * The demo workflow: scope the diff, review each file with a schema'd child,
 * then gate on the typecheck. The phase bodies live in `phases/`, each
 * importing only the contract it implements; this file imports the contracts
 * for the `phases` list and the implementations for `wf.phase`.
 */
export const reviewWorkflow = defineWorkflow({
  name: "review-demo",
  description: "Review the files changed against a base ref, then typecheck",
  args: Type.Object({ base: Type.String() }),
  result: review.output,
  phases: [scope, review],
  async run(wf: WorkflowContext<{ logRoot: string }>, args) {
    const scoped = await wf.phase(scopeImpl, args);
    // The log root comes from the host, which no journal line holds: the
    // run's arguments are journaled, and a journal never stores a path to
    // a recording.
    const found = await wf.phase(reviewImpl, {
      ...scoped,
      logRoot: wf.host.logRoot,
    });
    await wf.gate("typecheck", async () => {
      const result = await wf.exec.exec("bun", ["run", "typecheck"], {
        cwd: wf.cwd,
        signal: wf.signal,
      });
      return result.code === 0
        ? { ok: true }
        : { ok: false, detail: result.stdout.trim() || result.stderr.trim() };
    });
    return found;
  },
});

export default function workflowDemoExtension(pi: ExtensionAPI): void {
  pi.registerCommand("workflow-demo", {
    description:
      "Run the review workflow against a base ref (default main); progress shows in a widget",
    // The handler asks git where the repository's recordings go (the demo
    // loads without the session module that would have resolved it at
    // `session_start`), starts the run, hands it to the widget, and returns,
    // so the chat stays usable and the a mode can be opened while the
    // children run. Nothing is written to the chat: the runner is silent by
    // design and the widget in `widget.ts` is this demo's own logging surface.
    handler: async (
      args: string,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const base = args.trim() === "" ? "main" : args.trim();
      const logRoot = await refreshLogRoot(pi, ctx.cwd);
      const run = runWorkflow(
        { cwd: ctx.cwd, host: { logRoot } },
        reviewWorkflow,
        { base },
      );
      watchRun(ctx, run, reviewWorkflow.name);
    },
  });

  pi.registerCommand("workflow-demo-hide", {
    description: "Take the workflow demo's widget down",
    handler: async (
      _args: string,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      hideRun(ctx);
    },
  });
}
