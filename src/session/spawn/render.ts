import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { plainText, wordsCapped } from "../../core/layout/api.ts";
import { capText } from "../../core/subagents/api.ts";
import { CallTitle, elapsed, resultText } from "../agents/api.ts";

/** The tool's name, as the model calls it. */
export const SPAWN_AGENT = "spawn_agent";

function taskOf(args: unknown): string {
  const prompt = (args as { prompt?: unknown } | undefined)?.prompt;
  return typeof prompt === "string" ? prompt : "";
}

/** The most characters of a failure that says nothing of itself, closed and opened. */
const ERROR_SHOWN = 160;
const ERROR_OPENED = 2000;

/**
 * How a `spawn_agent` call draws: the task under its title, then what the
 * agent runs on, which only the call's execution knows, with what it does
 * while it runs and how long it took once it answered. The answer itself is
 * the model's to tell, so it shows only expanded, and without what the
 * model is told before it.
 *
 * A call that failed shows the line its details have for the user, with
 * what it was asked to run on, which nothing says it did, and expanded what
 * more they have for a reader: never what the model was told, which is
 * advice to it. One without such a line was refused by
 * Pi before it ran, in words for the model that repeat its arguments: of
 * those the row shows the first line, cut, and opened a bounded part.
 * Everything from outside is drawn as plain text.
 */
export function spawnPresentation(): Pick<
  ToolDefinition,
  "renderCall" | "renderResult"
> {
  return {
    renderCall: (args, theme, context) =>
      new CallTitle(
        theme,
        "Agent",
        "",
        taskOf(args),
        context?.expanded === true,
      ),
    renderResult: (output, { isPartial, expanded }, theme, context) => {
      const details = output.details as
        | {
            runs?: unknown;
            activity?: unknown;
            answer?: unknown;
            failed?: unknown;
            asked?: unknown;
            more?: unknown;
          }
        | undefined;
      const row = (text: string, color: "muted" | "error" = "muted") =>
        new Text(text && `\n${theme.fg(color, text)}`, 0, 0);
      const said = (value: unknown) =>
        typeof value === "string" ? plainText(value).trim() : "";
      const line = (...parts: string[]) =>
        parts.filter((part) => part !== "").join(" · ");
      const runs = said(details?.runs);
      const took =
        typeof context?.durationMs === "number"
          ? elapsed(context.durationMs)
          : "";
      if (context?.isError) {
        const whole = resultText(output);
        const failed = said(details?.failed);
        if (failed === "") {
          const [first = ""] = whole.split("\n");
          return row(
            expanded
              ? capText(whole, ERROR_OPENED, "head")
              : wordsCapped(first, ERROR_SHOWN) || "The call failed.",
            "error",
          );
        }
        const asked = said(details?.asked);
        const summary = line(failed, asked && `asked for ${asked}`, took);
        const more = said(details?.more);
        return row(
          expanded && more !== "" ? `${summary}\n\n${more}` : summary,
          "error",
        );
      }
      if (isPartial)
        return row(line(runs, said(details?.activity) || "Starting…"));
      const summary = line(runs, took);
      const answer = said(details?.answer);
      if (!expanded || answer === "") return row(summary || "Answered");
      return row(summary === "" ? answer : `${summary}\n\n${answer}`);
    },
  };
}
