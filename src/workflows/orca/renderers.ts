import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import {
  type ConversationRenderers,
  collectRenderers,
  type RendererRegistry,
} from "../../core/conversation/api.ts";
import { registerMentionsRenderer } from "../../core/mentions/api.ts";
import { markMessages } from "../../core/modal/api.ts";
import { ChipLines, chip, registerNotices } from "../../core/notice/api.ts";
import { registerRulesRenderer } from "../../core/rules/api.ts";
import type { ToolRenderers } from "../../core/subagents/api.ts";
import { AGENTS, AGENTS_NOTICE } from "../../session/agents/api.ts";
import { GITHUB_NOTICE } from "../../session/github/api.ts";
import { WEB_RESEARCH, webPresentation } from "../../session/web/api.ts";
import { GIT, WORKTREE_NOTICE } from "../../session/worktrees/api.ts";
import { registerDocuments } from "./approval.ts";
import { HEALTH, HEALTH_NOTICE } from "./health-runner.ts";
import { HUB, OBJ_NOTICE, OBJECTIVE, ORCA, ORCA_NOTICE } from "./notice.ts";
import { HUB_MESSAGE } from "./objective-child.ts";

/**
 * How everything Orca writes in a conversation draws: in Pi's own chat, where
 * `registerRenderers` puts it, and in a hub's view of an objective's session
 * (`objectiveRenderers`), which so shows the same rows.
 */

/** The conversation tools, and what their rows call them. */
export const TOOL_LABELS = {
  obj_investigate: "Investigate",
  obj_spike: "Spike",
  obj_interview: "Interview",
  obj_context: "Context",
  obj_research: "Research",
  obj_update: "Update",
  obj_decide: "Decision",
  obj_plan: "Plan",
  obj_start: "Start",
  obj_settle: "Settle",
  obj_stop: "Stop",
} as const;
/** The hub's own tools (`hub-tools.ts`). */
export const HUB_TOOL_LABELS = {
  hub_look: "Look",
  hub_new: "New",
  hub_send: "Message",
  hub_start: "Start",
  hub_stop: "Stop",
} as const;
export type HubTool = keyof typeof HUB_TOOL_LABELS;
export type ObjectiveTool = keyof typeof TOOL_LABELS;

/** What an objective tool's result carries for its rows. */
export interface ToolDetails {
  summary?: string;
  /** The models that did the call's work, `provider/id`. */
  models?: string[];
}

/** A tool's result: `value` for the model, `summary` for its row. */
export const toolResult = (value: unknown, summary: string) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  details: { summary },
});

/** The models named as the footer names the session's: their ids alone. */
const modelNames = (models: readonly string[]) =>
  models.map((model) => model.slice(model.indexOf("/") + 1)).join(", ");

/**
 * The title row: the chip, the tool's label, then the models that did its
 * work. pi draws the call before the result, so the models the result
 * renderer stores in the row's state are read when the row is drawn.
 */
class ToolTitle implements Component {
  constructor(
    private readonly theme: Theme,
    private readonly label: string,
    private readonly state: { models?: string[] } | undefined,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const models = this.state?.models ?? [];
    return new ChipLines(
      `${chip(this.theme, OBJECTIVE)} `,
      this.theme.fg("toolTitle", this.theme.bold(this.label)) +
        (models.length ? this.theme.fg("dim", ` · ${modelNames(models)}`) : ""),
    ).render(width);
  }
}

/** How the rows of an objective tool draw: its title, an empty row, what came of it. */
export function toolPresentation(
  label: string,
): Pick<ToolDefinition, "renderCall" | "renderResult"> {
  return {
    renderCall: (_args, theme, context) =>
      new ToolTitle(theme, label, context?.state),
    renderResult: (output, { isPartial }, theme, context) => {
      const details = output.details as ToolDetails | undefined;
      if (details?.models?.length && context?.state)
        context.state.models = details.models;
      const content = () =>
        output.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
      const text = (
        context.isError
          ? content()
          : isPartial
            ? "Working…"
            : (details?.summary ?? content())
      ).replace(/^(?:[ \t]*\n)+|^\s+$/, "");
      return new Text(
        text && `\n${theme.fg(context.isError ? "error" : "muted", text)}`,
        0,
        0,
      );
    },
  };
}

/** Tools the discussion often calls several times in a row: such calls share one row. */
const JOINED: ReadonlySet<string> = new Set<ObjectiveTool>([
  "obj_update",
  "obj_decide",
  "obj_investigate",
]);

/** The results of calls in a row as one, a line each, when the same models made them. */
const joinResults: NonNullable<ToolRenderers["join"]> = (results) => {
  const all = results.map(({ details }) => details as ToolDetails | undefined);
  const [first] = all;
  const models = first?.models ?? [];
  if (
    all.some(
      (details) =>
        details?.summary === undefined ||
        (details.models ?? []).join() !== models.join(),
    )
  )
    return undefined;
  const summary = all.map((details) => details?.summary).join("\n");
  return { content: [], details: { summary, models }, isError: false };
};

/** Registers how Orca's own messages and entries draw. */
export function registerRenderers(pi: RendererRegistry): void {
  // Padded as pi pads its own messages; expanded, it says what was asked.
  pi.registerMessageRenderer<{ summary: string; request?: string }>(
    "orca:context",
    (message, options, theme) =>
      new ChipLines(
        `${chip(theme, OBJECTIVE)} `,
        theme.fg("text", message.details?.summary ?? "Context loaded"),
        options.expanded && message.details?.request
          ? [theme.fg("muted", message.details.request)]
          : [],
        options.outputPad,
      ),
  );
  // What the hub said, without what the model is told of who said it.
  pi.registerMessageRenderer<{ summary: string }>(
    HUB_MESSAGE,
    (message, options, theme) => {
      const [first = "", ...rest] = (
        message.details?.summary ?? "A message from the hub"
      ).split("\n");
      return new ChipLines(
        `${chip(theme, HUB)} `,
        theme.fg("text", first),
        rest.map((line) => theme.fg("text", line)),
        options.outputPad,
      );
    },
  );
  registerNotices(pi, ORCA_NOTICE, ORCA);
  registerNotices(pi, OBJ_NOTICE, OBJECTIVE);
  registerNotices(pi, HEALTH_NOTICE, HEALTH);
  registerDocuments(pi);
}

/** The same for a view of an objective's session, with what the layers below write there. */
export function objectiveRenderers(): ConversationRenderers {
  return collectRenderers(
    (registry) => {
      registerMentionsRenderer(registry);
      registerRulesRenderer(registry);
      registerNotices(registry, AGENTS_NOTICE, AGENTS);
      registerNotices(registry, GITHUB_NOTICE, GIT);
      registerNotices(registry, WORKTREE_NOTICE, GIT);
      registerRenderers(registry);
      markMessages(registry);
    },
    {
      ...Object.fromEntries(
        Object.entries(TOOL_LABELS).map(([name, label]) => [
          name,
          {
            ...toolPresentation(label),
            ...(JOINED.has(name) ? { join: joinResults } : {}),
          },
        ]),
      ),
      [WEB_RESEARCH]: webPresentation(),
    },
  );
}
