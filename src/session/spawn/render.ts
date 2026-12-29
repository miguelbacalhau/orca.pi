import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { callRenderers, markOf } from "../../core/shell/api.ts";
import { AGENT_COLOR } from "../../core/theme/api.ts";
import { agentRow, answerRow, spokenReason } from "../agents/api.ts";

/** The tool's name, as the model calls it, and the one that lists and stops what it started. */
export const SPAWN_AGENT = "spawn_agent";
export const SPAWNED_AGENTS = "spawned_agents";
/** The message that brings an answer after its call returned. */
export const SPAWNED_ANSWER = "spawn_agent:answer";

/** What the row of a call, or of its answer, is told beside its text. */
export interface SpawnDetails {
  /** What the agent runs on, in words: of a call that is under way or answered. */
  runs?: string;
  /** What a call that gave no answer was to run on: nothing says that it did. */
  asked?: string;
  /** What the agent does now, while it runs. */
  activity?: string;
  /** It runs beside the conversation, which hears its answer later. */
  beside?: true;
  /** The agent's answer, without what the model is told before it. */
  answer?: string;
  /** The answer ended at the most its model may write. */
  cut?: true;
  /** The worktree that was kept, with what the agent left there. */
  kept?: string;
  /** Why no answer came, in a line for the user; the text is the model's. */
  failed?: string;
  /** What more the user reads of that once the row is opened. */
  more?: string;
  /** Of an answer in a message of its own: whose it is, and how long it took. */
  id?: string;
  title?: string;
  tookMs?: number;
}

const CUT = "cut off, not a complete answer";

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
          outcome: [
            details.beside === true ? "runs in the background" : "",
            details.cut === true ? CUT : "",
            details.kept ? `kept in ${said(details.kept)}` : "",
          ]
            .filter(Boolean)
            .join(" · "),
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

/** How an answer draws that came after its call: a row of the same agent. */
export function registerSpawnedAnswer(
  pi: Pick<ExtensionAPI, "registerMessageRenderer">,
): void {
  pi.registerMessageRenderer<SpawnDetails>(
    SPAWNED_ANSWER,
    ({ details = {} }, options, theme) => {
      const { title = "", tookMs, kept, cut, runs, asked, ...end } = details;
      return answerRow(
        "Agent",
        {
          ...end,
          ...ranOn(said(runs) || said(asked)),
          title,
          outcome: [cut ? CUT : "", kept ? `kept in ${kept}` : ""]
            .filter(Boolean)
            .join(" · "),
          ...(tookMs === undefined ? {} : { tookMs }),
        },
        theme,
        options.expanded,
        options.outputPad,
      );
    },
  );
}

/** How a call that lists or stops agents draws: what it found or did, in a line. */
export const spawnedPresentation = (): Pick<
  ToolDefinition,
  "renderShell" | "renderCall" | "renderResult"
> =>
  callRenderers({
    tool: SPAWNED_AGENTS,
    source: { name: "Agent", color: AGENT_COLOR },
    one: (call) => ({
      ...markOf(call),
      text:
        call.state === "failed"
          ? spokenReason(call.result?.text ?? "")
          : said(
              (call.result?.details as { summary?: unknown } | undefined)
                ?.summary,
            ) || "Agents in the background",
    }),
  });
