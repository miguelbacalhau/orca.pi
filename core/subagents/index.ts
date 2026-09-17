import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { agentStorageDirectories, listAgents, subagentsDir } from "./store.ts";
import { createAgentsViewerComponent } from "./viewer.ts";

/** Fast enough to read as live, slow enough to cost nothing. */
const POLL_INTERVAL_MS = 500;

/**
 * Core module of the orca.pi extension: its value is the `spawnAgent()` API in
 * `api.ts`, which sibling modules import via `"../subagents/api.ts"`. The one
 * thing it registers is `/agents`, the TUI viewer over the spawn directory,
 * which is why the root entry calls this wiring function.
 */
export default function subagentsExtension(pi: ExtensionAPI): void {
  pi.registerCommand("agents", {
    description: "List spawned subagents and tail their output",
    handler: async (
      _args: string,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      if (ctx.mode !== "tui") {
        // Guarded before anything reads the directory or touches ctx.ui, so a
        // non-TUI session fails with the mode, not an incidental error.
        throw new Error(
          `/agents requires TUI mode, but the current mode is "${ctx.mode}"`,
        );
      }
      const dir = subagentsDir(ctx.cwd);
      const agents = agentStorageDirectories(dir)
        .flatMap((directory) =>
          listAgents(directory).map((agent) => ({
            ...agent,
            outputFile: path.join(directory, `${agent.id}.txt`),
          })),
        )
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
      await ctx.ui.custom<undefined>((tui, theme, _keybindings, done) =>
        createAgentsViewerComponent({
          tui,
          theme,
          agents,
          dir,
          readFile: (file) => {
            try {
              return fs.readFileSync(file, "utf8");
            } catch {
              return ""; // not written yet, or removed under us
            }
          },
          pollIntervalMs: POLL_INTERVAL_MS,
          done: () => done(undefined),
        }),
      );
    },
  });
}
