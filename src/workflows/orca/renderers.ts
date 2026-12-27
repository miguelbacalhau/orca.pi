import type {
  ExtensionAPI,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Text,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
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
  chipFit,
  clipRows,
  type NoticeSource,
  BOX_PADDING as PADDING,
  registerNotices,
} from "../../core/notice/api.ts";
import { registerRulesRenderer } from "../../core/rules/api.ts";
import type { CallGroups, CallKind } from "../../core/shell/api.ts";
import type { ToolRenderers } from "../../core/subagents/api.ts";
import { AGENTS, AGENTS_NOTICE } from "../../session/agents/api.ts";
import {
  GITHUB_NOTICE,
  OLD_PR_TOOL,
  PR_ACT_TOOL,
  PR_TOOL,
  prActPresentation,
  prPresentation,
} from "../../session/github/api.ts";
import { SPAWN_AGENT, spawnPresentation } from "../../session/spawn/api.ts";
import { WEB_RESEARCH, webPresentation } from "../../session/web/api.ts";
import {
  GIT,
  WORKTREE_NOTICE,
  WORKTREE_TOOL,
  worktreeToolPresentation,
} from "../../session/worktrees/api.ts";
import { registerDocuments } from "./approval.ts";
import { HEALTH, HEALTH_NOTICE, HEALTH_TOOL } from "./health-runner.ts";
import { HUB, OBJ_NOTICE, OBJECTIVE, ORCA, ORCA_NOTICE } from "./notice.ts";
import { HUB_MESSAGE } from "./objective-child.ts";
import { objectiveNotice, PHASE_JOIN, type PhaseRows } from "./phase-rows.ts";
import { shownError } from "./refusals.ts";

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
  obj_archive: "Archive",
} as const;
/** The hub's own tools (`hub-tools.ts`). */
export const HUB_TOOL_LABELS = {
  hub_look: "Look",
  hub_new: "New",
  hub_send: "Message",
  hub_start: "Start",
  hub_stop: "Stop",
  hub_archive: "Archive",
} as const;
export type HubTool = keyof typeof HUB_TOOL_LABELS;
export type ObjectiveTool = keyof typeof TOOL_LABELS;

/** What an objective tool's result carries for its rows. */
export interface ToolDetails {
  summary?: string;
  /** The models of the agents the call ran, `provider/id`: none when it ran none. */
  models?: string[];
  /** A notice in the chat says what the call did: once it ended, it leaves no row. */
  told?: boolean;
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
  /** Whose row it is, by its chip: the objective's unless it says so. */
  source?: NoticeSource;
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

/**
 * The calls that write the objective's spec or its decisions: those of one
 * reply share a row, which says by id what they came to (`writesLine`).
 */
export const WRITES: CallKind & { kind: string } = {
  kind: "objective writes",
  counts: (name, args) =>
    name === "obj_decide" ||
    (name === "obj_update" &&
      (args as { write?: unknown } | null)?.write != null),
  note: (details) => {
    const summary = (details as ToolDetails | undefined)?.summary;
    return typeof summary === "string" ? summary : undefined;
  },
};

const IDS = /^([A-Z]+\d+(?:, [A-Z]+\d+)*) (added|changed|removed)$/;

/**
 * What several writes of one reply came to, in one line, from the line each
 * has for its own row (`decisionRow`, `objectiveChanges`): the decisions by
 * state and the spec's entries by what became of them, all by id
 * (`D2, D3 decided · D6 open · R1 added`), then whatever else changed, and
 * how many failed. A single write keeps its own line, which says more.
 */
export function writesLine(
  notes: readonly (string | undefined)[],
  failed = 0,
): string {
  const came = notes.filter((note) => note !== undefined);
  // A result that says nothing of itself: an old one, whose details are gone.
  const said = came.filter((note) => note !== "");
  const silent = came.length - said.length;
  const refused = failed ? [`${failed} failed`] : [];
  const [only] = said;
  if (came.length === 1 && only !== undefined)
    return [only.split("\n")[0], ...refused].join(" · ");
  /** A decision's last state, in the order they were first written. */
  const decisions = new Map<string, string>();
  const entries = new Map<string, string[]>();
  /** Non-goals added and removed, which each write only counts. */
  const counted = new Map<string, number>();
  const other: string[] = [];
  for (const note of said) {
    const [line = ""] = note.split("\n");
    const decision = /^(D\d+) (\w+)(?: · |$)/.exec(line);
    if (decision?.[1] && decision[2]) decisions.set(decision[1], decision[2]);
    else if (line.startsWith("Spec · "))
      for (const part of line.slice("Spec · ".length).split(" · ")) {
        const ids = IDS.exec(part);
        if (ids?.[1] && ids[2]) {
          const of = entries.get(ids[2]) ?? [];
          entries.set(ids[2], of);
          for (const id of ids[1].split(", "))
            if (!of.includes(id)) of.push(id);
          continue;
        }
        const count = /^(\d+) non-goals? (added|removed)$/.exec(part);
        if (count?.[1] && count[2])
          counted.set(
            count[2],
            (counted.get(count[2]) ?? 0) + Number(count[1]),
          );
        else if (part !== "nothing changed" && !other.includes(part))
          other.push(part);
      }
    else if (line && !other.includes(line)) other.push(line);
  }
  const states = new Map<string, string[]>();
  for (const [id, state] of decisions)
    states.set(state, [...(states.get(state) ?? []), id]);
  const told = (of: Map<string, string[]>) =>
    [...of].map(([what, ids]) => `${ids.join(", ")} ${what}`);
  const spec = [
    ...told(entries),
    ...[...counted].map(
      ([what, count]) => `${count} non-goal${count === 1 ? "" : "s"} ${what}`,
    ),
    ...other,
  ];
  const parts = [...told(states), ...spec];
  if (parts.length === 0 && silent > 0)
    return [`${silent} write${silent === 1 ? "" : "s"}`, ...refused].join(
      " · ",
    );
  if (parts.length === 0 && !failed) return "Spec · nothing changed";
  // Without a decision before it, an id alone does not say what it is of.
  const lead = states.size === 0 && spec.length > 0 ? "Spec · " : "";
  return lead + [...parts, ...refused].join(" · ");
}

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
  /** Whether a notice says what it did, so that it leaves no row. */
  told?: boolean;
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
  private drawn: { key: string; lines: string[] } | undefined;
  private readonly callId: string;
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
    /** Who says which calls are one reply's and share a row. */
    private readonly groups?: CallGroups,
  ) {
    this.callId = context.toolCallId;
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
    const group = this.groups?.of(this.callId);
    if (!group && this.groups?.dropped?.(this.callId)) return [];
    const key = `${width} ${this.state?.result === true} ${this.state?.told === true} ${JSON.stringify(group)}`;
    if (this.drawn?.key !== key)
      this.drawn = {
        key,
        lines: this.shared(width, group) ?? this.lines(width),
      };
    return this.drawn.lines;
  }

  /**
   * The row a reply's writes share, drawn by the last of them: the chip and
   * one line, without a box. Undefined for a call that draws itself: one
   * that is in no group or open, and one that failed alone, whose one line
   * says why.
   */
  private shared(
    width: number,
    group: ReturnType<CallGroups["of"]>,
  ): string[] | undefined {
    if (!group || this.expanded || group.open) return undefined;
    if (group.count === 1 && group.failed) return undefined;
    if (this.output !== undefined || !group.last) return [];
    const theme = this.theme;
    const notes = group.notes ?? [];
    const settled =
      notes.filter((note) => note !== undefined).length + group.failed;
    const { lead, margin, room } = chipFit(
      `${chip(theme, this.options.source ?? OBJECTIVE)} `,
      this.pad,
      width,
    );
    if (settled === 0)
      return clipRows(
        [
          margin +
            lead +
            theme.fg("dim", truncateToWidth(`${this.label}…`, room, "…")),
        ],
        width,
      );
    // What failed is said whatever else there is room for.
    const failed = group.failed ? `${group.failed} failed` : "";
    const said = notes.some((note) => note !== undefined)
      ? writesLine(notes)
      : "";
    const tail = failed && said ? ` · ${failed}` : failed;
    const line =
      truncateToWidth(said, Math.max(0, room - visibleWidth(tail)), "…") + tail;
    return clipRows(
      [margin + lead + theme.fg("muted", truncateToWidth(line, room, "…"))],
      width,
    );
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
    // What a notice says leaves no row: neither part, once it ended well.
    const told =
      this.state?.told ?? (output?.details as ToolDetails | undefined)?.told;
    if (!this.failed && told) return [];
    if (output === undefined) {
      // A failure that is one line has no title.
      if (brief && this.state?.result) return [];
      const models = this.state?.models ?? [];
      return this.box(width, [
        PADDING,
        new ChipLines(
          `${chip(theme, this.options.source ?? OBJECTIVE)} `,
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
    // A refusal that tells the model what to do next has other words for the user.
    const failure = () => shownError(content());
    if (brief) {
      const error = failure().trim();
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
        ? failure()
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
  /** For a tool whose calls of one reply share a row: which of them do. */
  shared?: { groups: CallGroups; counts(args: unknown): boolean },
): Pick<ToolDefinition, "renderShell" | "renderCall" | "renderResult"> {
  const groupsOf = (args: unknown) =>
    shared?.counts(args) ? shared.groups : undefined;
  return {
    renderShell: "self",
    renderCall: (args, theme, context) => {
      const groups = groupsOf(args);
      groups?.drawn?.(context.toolCallId, {
        expanded: context.expanded,
        waiting: context.isPartial,
      });
      return new RowPart(theme, label, options, context, undefined, groups);
    },
    renderResult: (output, _options, theme, context) => {
      const groups = groupsOf(context.args);
      if (!context.isPartial && !context.isError)
        groups?.noted?.(context.toolCallId, output.details, context.args);
      const state = context.state as RowState | undefined;
      const details = output.details as ToolDetails | undefined;
      if (state) {
        if (Array.isArray(details?.models) && details.models.length)
          state.models = details.models;
        state.result = true;
        state.told = !context.isPartial && details?.told === true;
      }
      return new RowPart(theme, label, options, context, output, groups);
    },
  };
}

/**
 * How the rows of the conversation tool `name` draw. `writes` says which of
 * the calls that write the objective are one reply's (`WRITES`): without it
 * each has a row.
 */
export const objectivePresentation = (
  name: ObjectiveTool,
  writes?: CallGroups,
) =>
  toolPresentation(
    TOOL_LABELS[name],
    ROWS[name],
    writes && { groups: writes, counts: (args) => WRITES.counts(name, args) },
  );

/**
 * Health's tools for the session's model, each the way to a verb of
 * `/health`, and how their rows draw. A look leaves none: what it found is
 * in the reply.
 */
const HEALTH_TOOLS = {
  health_look: { label: "Look", hidden: () => true, brief: true },
  health_fix: { label: "Fix" },
  health_mark: { label: "Mark" },
  health_answer: { label: "Answer" },
} as const satisfies Record<string, RowOptions & { label: string }>;
export type HealthTool = keyof typeof HEALTH_TOOLS;
export const healthToolLabel = (name: HealthTool): string =>
  HEALTH_TOOLS[name].label;
export const healthToolPresentation = (name: HealthTool) => {
  const { label, ...options } = HEALTH_TOOLS[name];
  return toolPresentation(label, { ...options, source: HEALTH });
};

/**
 * What `health_answer` was called before: no tool any more, but a chat from
 * then has its rows, which draw as they did, under Orca's chip.
 */
const OLD_ANSWER_TOOL = "orca_doctor";
const oldAnswerPresentation = () =>
  toolPresentation("Doctor", { source: ORCA });

/**
 * How a `health_signal` call draws: not at all. Its receipt is written for
 * the model. What comes of the signal is a notification; only one that could
 * not be saved is a `HEALTH` notice in the chat that noted it.
 */
export const healthPresentation = () =>
  toolPresentation("Health signal", {
    hidden: () => true,
    brief: true,
    source: HEALTH,
  });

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
        : name === OLD_ANSWER_TOOL
          ? oldAnswerPresentation()
          : name === WORKTREE_TOOL
            ? worktreeToolPresentation()
            : undefined),
  );
}

/**
 * Tools the discussion often calls several times in a row: such calls share
 * one row, a line each. Those that write the objective share one per reply
 * instead (`WRITES`).
 */
const JOINED: ReadonlySet<string> = new Set<ObjectiveTool>(["obj_investigate"]);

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

/**
 * Registers how Orca's own messages and entries draw. `phases` says, in Pi's
 * own chat, which finished phases share a row (`phase-rows.ts`).
 */
export function registerRenderers(
  pi: RendererRegistry,
  phases?: PhaseRows,
): void {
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
  pi.registerEntryRenderer(OBJ_NOTICE, objectiveNotice(phases));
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
            ...(WRITES.counts(name, { write: {} })
              ? {
                  grouped: {
                    kind: WRITES.kind,
                    counts: (args: unknown) => WRITES.counts(name, args),
                    ...(WRITES.note ? { note: WRITES.note } : {}),
                    renderers: (groups: CallGroups) =>
                      objectivePresentation(name, groups),
                  },
                }
              : {}),
          },
        ]),
      ),
      [WEB_RESEARCH]: webPresentation(),
      [SPAWN_AGENT]: spawnPresentation(),
      // In a room it draws nothing either, by the view's own rule.
      [HEALTH_TOOL]: { ...healthPresentation(), hidden: () => true },
      ...Object.fromEntries(
        (Object.keys(HEALTH_TOOLS) as HealthTool[]).map((name) => [
          name,
          {
            ...healthToolPresentation(name),
            ...(name === "health_look" ? { hidden: () => true } : {}),
          },
        ]),
      ),
      [OLD_ANSWER_TOOL]: oldAnswerPresentation(),
      [PR_TOOL]: prPresentation(),
      [OLD_PR_TOOL]: prPresentation(),
      [PR_ACT_TOOL]: prActPresentation(),
    },
    new Map([[OBJ_NOTICE, PHASE_JOIN]]),
  );
}
