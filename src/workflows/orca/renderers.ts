import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text } from "@earendil-works/pi-tui";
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
  /** The models of the agents the call ran, `provider/id`: none when it ran none. */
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

/** How a tool's rows differ from the usual: a title, an empty row, what came of it. */
export interface RowOptions {
  /**
   * Whether a call with these arguments leaves nothing on screen while it
   * runs and once it ended well: it only read, or what it did is told
   * elsewhere. Asked of arguments that still stream in too, so a row never
   * shows before it is known to stay.
   */
  hidden?(args: unknown): boolean;
  /**
   * A failure is one dim line, and the error only when expanded: it is
   * written for the model, which goes on by itself.
   */
  brief?: boolean;
}

/** What differs for which conversation tool. */
const ROWS: Partial<Record<ObjectiveTool, RowOptions>> = {
  // A read alone leaves nothing; a write says what it changed.
  obj_update: {
    hidden: (args) => (args as { write?: unknown } | null)?.write == null,
    brief: true,
  },
  obj_decide: { brief: true },
  obj_context: { hidden: () => true, brief: true },
  obj_interview: { hidden: () => true, brief: true },
  // What was decided is a notice of its own.
  obj_settle: { hidden: () => true, brief: true },
};

/** The most of an error its one line says. */
const REFUSAL_CHARS = 100;

/** An error's first sentence, on one line. */
function firstSentence(error: string): string {
  const flat = error.replace(/\s+/g, " ").trim();
  const [sentence = ""] = flat.split(/(?<=[.!?])\s/);
  const short = sentence.replace(/[.:]$/, "");
  return short.length > REFUSAL_CHARS
    ? `${short.slice(0, REFUSAL_CHARS - 1).trimEnd()}…`
    : short;
}

/** What the result's renderer leaves for the row, which Pi draws before it. */
interface RowState {
  /** The models that did the call's work. */
  models?: string[];
  result?: { content: { type: string; text?: string }[]; details?: unknown };
}

type RowContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

const NOTHING: Component = { render: () => [], invalidate: () => {} };

/**
 * A tool's whole row, drawn by itself (`renderShell: "self"`), since the box
 * Pi puts around a tool's renderers leaves an empty row where they draw
 * nothing. It is the same box otherwise: the chip, the tool's label and the
 * models that did its work, an empty row, what came of it.
 */
class ToolRow implements Component {
  private drawn: { width: number; lines: string[] } | undefined;

  constructor(
    private readonly theme: Theme,
    private readonly label: string,
    private readonly options: RowOptions,
    private readonly context: RowContext,
  ) {}

  invalidate(): void {
    this.drawn = undefined;
  }

  /** Read as the row is drawn: the result's renderer ran since this was made. */
  render(width: number): string[] {
    if (this.drawn?.width !== width)
      this.drawn = { width, lines: this.lines(width) };
    return this.drawn.lines;
  }

  private lines(width: number): string[] {
    const theme = this.theme;
    const context = this.context;
    const state = context.state as RowState | undefined;
    const result = state?.result;
    const failed = context.isError && result !== undefined;
    const content = () =>
      (result?.content ?? [])
        .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
        .join("\n");
    if (failed && this.options.brief) {
      const error = content().trim();
      const why = firstSentence(error);
      const line = `${this.label} failed${why ? ` · ${why}` : ""}`;
      return new Text(
        theme.fg("dim", line) +
          (context.expanded && error ? `\n${theme.fg("error", error)}` : ""),
        context.outputPad,
        0,
      )
        .render(width)
        .slice();
    }
    if (!failed && this.options.hidden?.(context.args)) return [];
    const details = result?.details as ToolDetails | undefined;
    const models = state?.models ?? [];
    const text = (
      result === undefined
        ? ""
        : failed
          ? content()
          : context.isPartial
            ? "Working…"
            : typeof details?.summary === "string"
              ? details.summary
              : content()
    ).replace(/^(?:[ \t]*\n)+|^\s+$/, "");
    const tone = context.isPartial
      ? "toolPendingBg"
      : failed
        ? "toolErrorBg"
        : "toolSuccessBg";
    const box = new Box(context.outputPad, 1, (row) => theme.bg(tone, row));
    box.addChild(
      new ChipLines(
        `${chip(theme, OBJECTIVE)} `,
        theme.fg("toolTitle", theme.bold(this.label)) +
          (models.length ? theme.fg("dim", ` · ${modelNames(models)}`) : ""),
      ),
    );
    if (text)
      box.addChild(
        new Text(`\n${theme.fg(failed ? "error" : "muted", text)}`, 0, 0),
      );
    return box.render(width).slice();
  }
}

/** How the rows of an objective or hub tool draw. */
export function toolPresentation(
  label: string,
  options: RowOptions = {},
): Pick<ToolDefinition, "renderShell" | "renderCall" | "renderResult"> {
  return {
    renderShell: "self",
    renderCall: (_args, theme, context) =>
      new ToolRow(theme, label, options, context),
    renderResult: (output, _options, _theme, context) => {
      const state = context.state as RowState;
      const details = output.details as ToolDetails | undefined;
      if (Array.isArray(details?.models) && details.models.length)
        state.models = details.models;
      state.result = output;
      return NOTHING;
    },
  };
}

/** How the rows of the conversation tool `name` draw. */
export const objectivePresentation = (name: ObjectiveTool) =>
  toolPresentation(TOOL_LABELS[name], ROWS[name]);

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
        typeof details?.summary !== "string" ||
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
        (Object.keys(TOOL_LABELS) as ObjectiveTool[]).map((name) => [
          name,
          {
            ...objectivePresentation(name),
            ...(ROWS[name]?.hidden ? { hidden: ROWS[name].hidden } : {}),
            ...(JOINED.has(name) ? { join: joinResults } : {}),
          },
        ]),
      ),
      [WEB_RESEARCH]: webPresentation(),
    },
  );
}
