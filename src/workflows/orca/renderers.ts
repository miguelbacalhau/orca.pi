import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type ConversationRenderers,
  collectRenderers,
  type RendererRegistry,
} from "../../core/conversation/api.ts";
import { plainText, wordsCapped } from "../../core/layout/api.ts";
import { registerMentionsRenderer } from "../../core/mentions/api.ts";
import { hideNotes } from "../../core/modal/api.ts";
import {
  ChatRow,
  Lines,
  type RowSource,
  registerNotices,
  renderNotice,
  rowParts,
} from "../../core/notice/api.ts";
import { registerRulesRenderer } from "../../core/rules/api.ts";
import {
  type Call,
  type CallGroups,
  type CallKind,
  callRenderers,
} from "../../core/shell/api.ts";
import { AGENTS, AGENTS_NOTICE } from "../../session/agents/api.ts";
import {
  GITHUB_NOTICE,
  OLD_PR_TOOL,
  PR_ACT_TOOL,
  PR_TOOL,
  prActPresentation,
  prPresentation,
} from "../../session/github/api.ts";
import {
  registerSpawnedAnswer,
  SPAWN_AGENT,
  SPAWNED_AGENTS,
  spawnedPresentation,
  spawnPresentation,
} from "../../session/spawn/api.ts";
import { WEB_RESEARCH, webPresentation } from "../../session/web/api.ts";
import {
  GIT,
  WORKTREE_NOTICE,
  WORKTREE_TOOL,
  worktreeToolPresentation,
} from "../../session/worktrees/api.ts";
import { registerDocuments } from "./approval.ts";
import { HEALTH, HEALTH_NOTICE, HEALTH_TOOL } from "./health-runner.ts";
import {
  type ContextDetails,
  HUB,
  OBJ_NOTICE,
  OBJECTIVE,
  ORCA,
  ORCA_NOTICE,
} from "./notice.ts";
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
  hub_close: "Close",
  hub_archive: "Archive",
} as const;
export type HubTool = keyof typeof HUB_TOOL_LABELS;
export type ObjectiveTool = keyof typeof TOOL_LABELS;

/** What an objective tool's result carries for its rows. */
export interface ToolDetails {
  summary?: string;
  /** Whether the user has to see to something the summary says. */
  look?: boolean;
  /** The models of the agents the call ran, `provider/id`: none when it ran none. */
  models?: string[];
  /** A notice in the chat says what the call did: once it ended, it leaves no row. */
  told?: boolean;
}

/**
 * A tool's result: `value` for the model, `summary` for its row, whose first
 * line is all of it until it is opened. `look` is for one that ended with
 * something the user has to see to, which the row then marks and shows whole.
 */
export const toolResult = (
  value: unknown,
  summary: string,
  { look = false }: Pick<ToolDetails, "look"> = {},
) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  details: { summary, ...(look ? { look } : {}) },
});

/** The models named as the footer names the session's: their ids alone. */
const modelNames = (models: readonly string[]) =>
  models.map((model) => model.slice(model.indexOf("/") + 1)).join(", ");

/** How a tool's row differs from the usual. */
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
   * Of a failure the closed row says the first sentence alone: the model goes
   * on by itself.
   */
  brief?: boolean;
  /** Whose row it is: the objective's unless it says so. */
  source?: RowSource;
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
  return wordsCapped(short, REFUSAL_CHARS);
}

/** What a failed call says of itself: in a line until it is opened, and then whole. */
const errorOf = (call: Call): string =>
  shownError(call.result?.text ?? "").trim();

const detailsOf = (call: Call) =>
  call.result?.details as ToolDetails | undefined;

/** What came of a call, a line each: the first is its row. */
const summaryOf = (call: Call): string[] => {
  const summary = detailsOf(call)?.summary;
  return typeof summary === "string" ? summary.trim().split("\n") : [];
};

/** How the rows of an objective or hub tool draw. */
export function toolPresentation(
  tool: string,
  label: string,
  options: RowOptions = {},
  /** For a tool whose calls of one reply share a row: which of them do. */
  shared?: { groups: CallGroups; counts(args: unknown): boolean },
): Pick<ToolDefinition, "renderShell" | "renderCall" | "renderResult"> {
  return callRenderers(
    {
      tool,
      source: options.source ?? OBJECTIVE,
      shares: (args) => shared?.counts(args) ?? false,
      // One that failed is never left out, nor one of which nobody knows
      // whether what it did is told anywhere.
      hidden: (call) =>
        (call.state === "runs" || call.state === "came") &&
        (options.hidden?.(call.args) === true ||
          (call.state === "came" && detailsOf(call)?.told === true)),
      one(call, opened) {
        const models = detailsOf(call)?.models ?? [];
        const ran = models.length ? [modelNames(models)] : [];
        if (call.state === "failed") {
          const [first = "", ...rest] = errorOf(call).split("\n");
          if (opened) return { text: `${label} failed`, details: ran };
          // What a call is retried by the model itself is said in short; of
          // any other all of it, which may end in what the user is to type.
          return options.brief
            ? {
                text: `${label} failed`,
                details: [firstSentence(first), ...ran],
              }
            : {
                text: `${label} failed`,
                details: [first, ...ran],
                under: rest,
              };
        }
        const [came] = call.state === "came" ? summaryOf(call) : [];
        if (!came) return { text: label, details: ran };
        const { text, details } = rowParts(came);
        return {
          text,
          details: [...details, ...ran],
          ...(detailsOf(call)?.look ? { mark: "look" } : {}),
        };
      },
      several(group) {
        const notes = group.notes ?? [];
        const failed = group.failed ? [`${group.failed} failed`] : [];
        if (!notes.some((note) => note !== undefined)) {
          if (group.working || !group.failed)
            return { text: label, details: failed };
          return group.failed === group.count
            ? { text: `${group.count} writes failed` }
            : { text: `${group.count} writes`, details: failed };
        }
        // What failed is said whatever else there is room for.
        const { text, details } = rowParts(writesLine(notes));
        return { text, details: [...failed, ...details] };
      },
      result: (_result, _options, theme, _context, call) => {
        const failed = call.state === "failed";
        const lines = failed
          ? errorOf(call).split("\n")
          : call.state === "came"
            ? summaryOf(call).slice(1)
            : [];
        const color = failed ? "error" : "muted";
        return new Lines(lines.map((line) => theme.fg(color, plainText(line))));
      },
    },
    shared?.groups,
  );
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
    name,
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
  return toolPresentation(name, label, { ...options, source: HEALTH });
};

/**
 * What `health_answer` was called before: no tool any more, but a chat from
 * then has its rows, which draw as Orca's.
 */
const OLD_ANSWER_TOOL = "orca_doctor";
const oldAnswerPresentation = () =>
  toolPresentation(OLD_ANSWER_TOOL, "Doctor", { source: ORCA });

/**
 * How a `health_signal` call draws: not at all. Its receipt is written for
 * the model. What comes of the signal is a notification; only one that could
 * not be saved is a `HEALTH` notice in the chat that noted it.
 */
export const healthPresentation = () =>
  toolPresentation(HEALTH_TOOL, "Health signal", {
    hidden: () => true,
    brief: true,
    source: HEALTH,
  });

/** The tool that reads and changes what `/orca config` does. */
export const CONFIG_TOOL = "orca_config";
/** How its rows draw: a read leaves none. */
export const configPresentation = () =>
  toolPresentation(CONFIG_TOOL, "Config", {
    hidden: (args) => Object.keys(args ?? {}).every((name) => name === "stage"),
    source: ORCA,
  });

/** How the rows of the hub's tool `name` draw. */
export const hubPresentation = (name: HubTool) =>
  toolPresentation(name, HUB_TOOL_LABELS[name], ROWS[name]);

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

/** How the failures began that a message with the context told before it kept a `level`. */
const OLD_FAILURE =
  /^(?:(?:Planning|Spike \S+|(?:Investigation|Audit)(?: \d+)?) failed|Orca could not )/;

/**
 * Registers how Orca's own messages and entries draw. `phases` says, in Pi's
 * own chat, which finished phases share a row (`phase-rows.ts`).
 */
export function registerRenderers(
  pi: RendererRegistry,
  phases?: PhaseRows,
): void {
  pi.registerMessageRenderer<ContextDetails>(
    "orca:context",
    ({ details }, options, theme) => {
      const summary = details?.summary ?? "Context loaded";
      // An older chat has the question of an investigation apart; of
      // everything else that was the model's instructions.
      const more =
        details?.more ??
        (/^(?:Investigation|Audit) /.test(summary)
          ? (details as { request?: string }).request
          : undefined);
      // Nor does one from then say that it tells of a failure, but by its text.
      const level =
        details?.level ??
        (details && "request" in details && OLD_FAILURE.test(summary)
          ? "warning"
          : "info");
      return renderNotice(
        theme,
        OBJECTIVE,
        {
          level,
          text: more ? `${summary}\n${more}` : summary,
          // Without it a warning says all of its text until it is opened.
          ...(level === "info" ? {} : { closed: summary }),
        },
        options.expanded,
        options.outputPad,
      );
    },
  );
  // What the hub said, whole and without what the model is told of who said it.
  pi.registerMessageRenderer<{ summary: string }>(
    HUB_MESSAGE,
    (message, options, theme) => {
      const [text = "", ...rest] = (
        message.details?.summary ?? "A message from the hub"
      ).split("\n");
      return new ChatRow(
        theme,
        HUB,
        {
          row: { text },
          opened: true,
          body: [
            new Lines(rest.map((line) => theme.fg("text", plainText(line)))),
          ],
        },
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
      registerSpawnedAnswer(registry);
      registerNotices(registry, GITHUB_NOTICE, GIT);
      registerNotices(registry, WORKTREE_NOTICE, GIT);
      registerRenderers(registry);
      hideNotes(registry);
    },
    {
      ...Object.fromEntries(
        (Object.keys(TOOL_LABELS) as ObjectiveTool[]).map((name) => [
          name,
          {
            ...objectivePresentation(name),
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
      [SPAWNED_AGENTS]: spawnedPresentation(),
      [HEALTH_TOOL]: healthPresentation(),
      ...Object.fromEntries(
        (Object.keys(HEALTH_TOOLS) as HealthTool[]).map((name) => [
          name,
          healthToolPresentation(name),
        ]),
      ),
      [OLD_ANSWER_TOOL]: oldAnswerPresentation(),
      [CONFIG_TOOL]: configPresentation(),
      [PR_TOOL]: prPresentation(),
      [OLD_PR_TOOL]: prPresentation(OLD_PR_TOOL),
      [PR_ACT_TOOL]: prActPresentation(),
    },
    new Map([[OBJ_NOTICE, PHASE_JOIN]]),
  );
}
