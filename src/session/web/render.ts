import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { webResearchAgent } from "../../agents/web-research.ts";
import { plainText } from "../../core/layout/api.ts";
import { CallTitle, elapsed, resultText } from "../agents/api.ts";

/** The tool's name, as the model calls it. */
export const WEB_RESEARCH = "web_research";

function questionOf(args: unknown): string {
  const question = (args as { question?: unknown } | undefined)?.question;
  return typeof question === "string" ? question : "";
}

/**
 * How a `web_research` call draws: the question under its title, then what
 * the agent does while it runs, and once it answered how many pages it
 * links and how long it took. The answer itself is the model's to tell, so
 * it shows only expanded. Everything from outside is drawn as plain text.
 */
export function webPresentation(): Pick<
  ToolDefinition,
  "renderCall" | "renderResult"
> {
  return {
    renderCall: (args, theme, context) =>
      new CallTitle(
        theme,
        "Web research",
        webResearchAgent.model ?? "",
        questionOf(args),
        context?.expanded === true,
      ),
    renderResult: (output, { isPartial, expanded }, theme, context) => {
      const details = output.details as
        | { activity?: unknown; links?: unknown }
        | undefined;
      const content = resultText(output);
      const row = (text: string, color: "muted" | "error" = "muted") =>
        new Text(text && `\n${theme.fg(color, text)}`, 0, 0);
      if (context?.isError) return row(content, "error");
      if (isPartial)
        return row(
          typeof details?.activity === "string"
            ? plainText(details.activity)
            : "Starting…",
        );
      const links = typeof details?.links === "number" ? details.links : 0;
      const took =
        typeof context?.durationMs === "number"
          ? ` · ${elapsed(context.durationMs)}`
          : "";
      const summary = `${links} link${links === 1 ? "" : "s"}${took}`;
      return row(expanded ? `${summary}\n\n${content}` : summary);
    },
  };
}
