import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runExecutionDemo } from "./scenario.ts";

export default function executionDemo(pi: ExtensionAPI): void {
  pi.registerCommand("execution-demo", {
    description:
      "Exercise scheduling, checkpoint recovery and verified publication in a scratch repository",
    handler: async (_args, ctx) => {
      try {
        ctx.ui.notify(JSON.stringify(await runExecutionDemo(pi)), "info");
      } catch (error) {
        ctx.ui.notify(String(error), "error");
      }
    },
  });
}
