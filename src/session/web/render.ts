import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { webResearchAgent } from "../../agents/web-research.ts";
import { plainText } from "../../core/layout/api.ts";
import { ChipLines, chip } from "../../core/notice/api.ts";
import { AGENTS, elapsed } from "../agents/api.ts";

/** The tool's name, as the model calls it. */
export const WEB_RESEARCH = "web_research";

/** The most characters of a question that a row shows before it is opened. */
const QUESTION_SHOWN = 160;

/** A question in short: the start of its first line, and how many lines follow. */
function inShort(question: string): string {
  const [first = "", ...rest] = question.trim().split("\n");
  const characters = [...first];
  const shown =
    characters.length > QUESTION_SHOWN
      ? `${characters.slice(0, QUESTION_SHOWN - 1).join("")}…`
      : first;
  return rest.length ? `${shown} +${rest.length}` : shown;
}

function questionOf(args: unknown): string {
  const question = (args as { question?: unknown } | undefined)?.question;
  return typeof question === "string" ? question : "";
}

/** The title: the chip of the mode that holds the agent's transcript, and the question. */
class Title implements Component {
  constructor(
    private readonly theme: Theme,
    private readonly question: string,
    private readonly expanded: boolean,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const theme = this.theme;
    const question = plainText(this.question).replace(/\t/g, "  ");
    const lines = this.expanded
      ? question.trim().split("\n")
      : [inShort(question)];
    return new ChipLines(
      `${chip(theme, AGENTS)} `,
      theme.fg("toolTitle", theme.bold("Web research")) +
        theme.fg("dim", ` · ${webResearchAgent.model}`),
      lines.map((line) => theme.fg("muted", line)),
    ).render(width);
  }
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
      new Title(theme, questionOf(args), context?.expanded === true),
    renderResult: (output, { isPartial, expanded }, theme, context) => {
      const details = output.details as
        | { activity?: unknown; links?: unknown }
        | undefined;
      const content = plainText(
        output.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n"),
      ).trim();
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
