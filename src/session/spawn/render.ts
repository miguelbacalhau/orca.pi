import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { agentRow } from "../agents/api.ts";

/** The tool's name, as the model calls it. */
export const SPAWN_AGENT = "spawn_agent";

const said = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

/** What a call ran on, from the words the model is told: its model's id alone, and all of it. */
function ranOn(words: string): { model?: string; runs?: string } {
  const parts = /^(\S+?)( on [^,]+)?(, .*)?$/.exec(words);
  if (!parts) return words ? { model: words, runs: words } : {};
  const [, id = "", harness = " on Pi", rest = ""] = parts;
  return {
    model: id.slice(id.indexOf("/") + 1),
    runs: `${id}${harness}${rest}`,
  };
}

/**
 * How a `spawn_agent` call draws: its title, what the agent does while it
 * runs, and the model with how long it took once it answered. The answer
 * itself is the model's to tell, so only its start shows, once the row is
 * opened, and without what the model is told before it.
 *
 * A call that failed says the line its details have for the user, with what
 * it was asked to run on, which nothing says it did, and opened what more
 * they have for a reader: never what the model was told, which is advice to
 * it. One without such a line was refused by Pi before it ran, in words for
 * the model that repeat its arguments: of those the first line says why.
 */
export const spawnPresentation = (): Pick<
  ToolDefinition,
  "renderShell" | "renderCall" | "renderResult"
> =>
  agentRow({
    tool: SPAWN_AGENT,
    name: "Agent",
    task: ({ prompt }) => prompt,
    ending(call) {
      const details = (call.result?.details ?? {}) as Record<string, unknown>;
      const failed = said(details.failed);
      const ran = ranOn(said(details.runs) || said(details.asked));
      if (call.state !== "failed")
        return {
          ...ran,
          activity: said(details.activity),
          answer: said(details.answer),
        };
      const text = call.result?.text ?? "";
      return {
        ...ran,
        failed: failed || text,
        spoken: failed !== "",
        more: failed ? said(details.more) : text,
      };
    },
  });
