import type {
  ExtensionAPI,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import {
  type ConversationRenderers,
  collectRenderers,
  type RendererRegistry,
} from "../../core/conversation/api.ts";
import { registerMentionsRenderer } from "../../core/mentions/api.ts";
import { markMessages } from "../../core/modal/api.ts";
import {
  boxRows,
  ChipLines,
  chip,
  BOX_PADDING as PADDING,
  registerNotices,
} from "../../core/notice/api.ts";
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
   * Pi's HTML export asks the same renderers and gives them no sign of it,
   * so there such a call falls back to Pi's own record of a tool: its
   * arguments and what the model received. That is accepted: guessing at an
   * export from the context could show the row in the chat.
   */
  hidden?(args: unknown): boolean;
  /**
   * A failure is one dim line, and the error only when expanded: it is
   * written for the model, which goes on by itself.
   */
  brief?: boolean;
}

/** What differs for which tool of the conversation or the hub. */
const ROWS: Partial<Record<ObjectiveTool | HubTool, RowOptions>> = {
  // The hub's model looks before it answers; what it found is in its reply.
  hub_look: { hidden: () => true, brief: true },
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

/** What the result's renderer leaves for the title, which Pi makes before it. */
interface RowState {
  /** The models that did the call's work. */
  models?: string[];
  /** Whether the call has a result, which then closes the box. */
  result?: boolean;
}

type RowContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
type Output = Parameters<NonNullable<ToolDefinition["renderResult"]>>[0];

/**
 * One of the two parts of a tool's row, which draws itself
 * (`renderShell: "self"`): the box Pi puts around a tool's renderers keeps an
 * empty row where they draw nothing. Together the parts are that box: the
 * chip, the tool's label and the models that did its work, then an empty row
 * and what came of it. Each is whole by itself too, as an export draws them.
 */
class RowPart implements Component {
  private drawn: { width: number; lines: string[] } | undefined;
  private readonly state: RowState | undefined;
  private readonly args: unknown;
  private readonly failed: boolean;
  private readonly partial: boolean;
  private readonly expanded: boolean;
  private readonly pad: number;

  /** No more of `context` is kept: it leads to every row drawn before. */
  constructor(
    private readonly theme: Theme,
    private readonly label: string,
    private readonly options: RowOptions,
    context: RowContext,
    /** The result, in the part that draws it. */
    private readonly output?: Output,
  ) {
    this.state = context.state as RowState | undefined;
    this.args = context.args;
    this.failed = context.isError;
    this.partial = context.isPartial;
    this.expanded = context.expanded;
    this.pad = context.outputPad;
  }

  invalidate(): void {
    this.drawn = undefined;
  }

  /** Read as the row is drawn: the result's renderer ran since the title was made. */
  render(width: number): string[] {
    if (this.drawn?.width !== width)
      this.drawn = { width, lines: this.lines(width) };
    return this.drawn.lines;
  }

  private box(width: number, parts: Component[]): string[] {
    return boxRows(
      this.theme,
      { pad: this.pad, partial: this.partial, failed: this.failed },
      parts,
      width,
    );
  }

  private lines(width: number): string[] {
    const theme = this.theme;
    const output = this.output;
    const brief = this.failed && this.options.brief;
    if (!this.failed && this.options.hidden?.(this.args)) return [];
    if (output === undefined) {
      // A failure that is one line has no title.
      if (brief && this.state?.result) return [];
      const models = this.state?.models ?? [];
      return this.box(width, [
        PADDING,
        new ChipLines(
          `${chip(theme, OBJECTIVE)} `,
          theme.fg("toolTitle", theme.bold(this.label)) +
            (models.length ? theme.fg("dim", ` · ${modelNames(models)}`) : ""),
        ),
        ...(this.state?.result ? [] : [PADDING]),
      ]);
    }
    const content = () =>
      output.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
    if (brief) {
      const error = content().trim();
      const why = firstSentence(error);
      const line = `${this.label} failed${why ? ` · ${why}` : ""}`;
      return new Text(
        theme.fg("dim", line) +
          (this.expanded && error ? `\n${theme.fg("error", error)}` : ""),
        this.pad,
        0,
      )
        .render(width)
        .slice();
    }
    const details = output.details as ToolDetails | undefined;
    const text = (
      this.failed
        ? content()
        : this.partial
          ? "Working…"
          : typeof details?.summary === "string"
            ? details.summary
            : content()
    ).replace(/^(?:[ \t]*\n)+|^\s+$/, "");
    return this.box(width, [
      ...(text
        ? [
            new Text(
              `\n${theme.fg(this.failed ? "error" : "muted", text)}`,
              0,
              0,
            ),
          ]
        : []),
      PADDING,
    ]);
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
      new RowPart(theme, label, options, context),
    renderResult: (output, _options, theme, context) => {
      const state = context.state as RowState | undefined;
      const details = output.details as ToolDetails | undefined;
      if (state) {
        if (Array.isArray(details?.models) && details.models.length)
          state.models = details.models;
        state.result = true;
      }
      return new RowPart(theme, label, options, context, output);
    },
  };
}

/** How the rows of the conversation tool `name` draw. */
export const objectivePresentation = (name: ObjectiveTool) =>
  toolPresentation(TOOL_LABELS[name], ROWS[name]);

/** How the rows of the hub's tool `name` draw. */
export const hubPresentation = (name: HubTool) =>
  toolPresentation(HUB_TOOL_LABELS[name], ROWS[name]);

/**
 * Says how the hub's tools draw as the extension loads. The tools themselves
 * are registered when a session starts as a hub, after Pi has drawn a chat it
 * resumed or reloaded: without this, their rows there would be Pi's record
 * of an unknown tool, a read that leaves no row included.
 */
export function registerHubRows(
  pi: Pick<ExtensionAPI, "registerToolRenderer">,
): void {
  pi.registerToolRenderer(
    (name, next) =>
      next() ??
      (Object.hasOwn(HUB_TOOL_LABELS, name)
        ? hubPresentation(name as HubTool)
        : undefined),
  );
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
