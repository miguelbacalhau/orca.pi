import type {
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import type {
  Component,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
  closedRow,
  drew,
  Hung,
  openedRow,
  type RowSource,
  type RowText,
} from "../notice/api.ts";
import type { CallGroup, CallGroups } from "./groups.ts";
import { isLost, lostContent } from "./lost.ts";

/** How a tool draws, whatever its arguments, details and state are. */
export interface Renderers {
  renderShell?: "default" | "self";
  // biome-ignore lint/suspicious/noExplicitAny: a caller's tool has its own types.
  renderCall?(args: any, theme: Theme, context: any): Component;
  renderResult?(
    // biome-ignore lint/suspicious/noExplicitAny: a caller's tool has its own types.
    result: any,
    options: ToolRenderResultOptions,
    theme: Theme,
    // biome-ignore lint/suspicious/noExplicitAny: a caller's tool has its own types.
    context: any,
  ): Component;
}

/**
 * Whether `base` draws as `pis` does, which is Pi's own of the same tool.
 * Either half may be another extension's, and says what a row of ours would
 * not. Pi makes some of its renderers anew for each definition, so they are
 * known by their source.
 */
export const drawsAs = (base: Renderers, pis: Renderers): boolean =>
  base.renderShell === pis.renderShell &&
  String(base.renderCall) === String(pis.renderCall) &&
  String(base.renderResult) === String(pis.renderResult);

/**
 * Where a call stands: `runs` until it `came` or `failed`, and `lost` where
 * its session ended first, so that nobody knows what it did. Decided in this
 * file alone, for Pi's chat, a room and a log; a row only reads it.
 */
export type CallState = "runs" | "came" | "failed" | "lost";

/** What a call's row knows of it, as Pi last told it. */
export interface Call {
  id: string;
  args: Record<string, unknown>;
  /** Where its tool resolves a path. */
  cwd: string;
  /** Pi's `outputPad` setting. */
  pad: number;
  expanded: boolean;
  state: CallState;
  /** It failed since Pi did not run it: what it was given does not fit its tool, or may be cut short. */
  refused?: boolean;
  /** What a click made of a row that has neither a reply's nor a result to open by. */
  clicked?: boolean | undefined;
  /** How long it took, where Pi recorded that. */
  durationMs?: number | undefined;
  /** Its result, or what of it is there while it runs. */
  result?: { text: string; details: unknown };
}

/** What `callRenderers` is told of a tool. */
export interface CallRow {
  /** The tool's name, as Pi's refusal of a call says it. */
  tool: string;
  /** Who speaks: the tool's label. */
  source: RowSource | ((call: Call) => RowSource);
  /** Whether a call shares its row with the others of its reply. Default: all do. */
  shares?(args: unknown): boolean;
  /** Whether a call leaves no row at all, by what is known of it when it is drawn. */
  hidden?(call: Call): boolean;
  /**
   * The call itself, in a line. Of one that is `opened` all of it, since
   * nothing is said again under it. Asked for when the row is drawn.
   */
  one(call: Call, opened: boolean): RowText;
  /** The calls of a reply that share the row, once there are several. */
  several?(group: CallGroup, call: Call): RowText;
  /**
   * What hangs under an opened call of its own arguments. Called whenever Pi
   * has the call drawn, opened or not, for what a tool's own renderer does
   * then beside drawing.
   */
  call?(
    args: unknown,
    theme: Theme,
    // biome-ignore lint/suspicious/noExplicitAny: Pi's context, whatever the tool's types.
    context: any,
    call: Call,
  ): Part;
  /** Whether an empty row parts what hangs of its result from what hangs of its arguments. */
  parted?: boolean;
  /** What hangs under it of its result; the same goes for when it is called. */
  result?(
    // biome-ignore lint/suspicious/noExplicitAny: a caller's tool has its own types.
    result: any,
    options: ToolRenderResultOptions,
    theme: Theme,
    // biome-ignore lint/suspicious/noExplicitAny: Pi's context, whatever the tool's types.
    context: any,
    call: Call,
  ): Part;
}

/** Something to hang under a row; a function makes it when it is first drawn, where that costs. */
export type Part = Component | (() => Component | undefined) | undefined;

/** The mark of a call that is a row of its own. */
export const markOf = ({ state }: Call): Pick<RowText, "mark"> =>
  state === "came" ? {} : { mark: state === "lost" ? "look" : state };

/** What a reply's row says while it goes on: how many calls so far, and the last of them. */
export const soFar = (count: number, calls: string, last: string): string =>
  `${count} ${calls} so far${last && ` · ${last}`}`;

/** What is said of a call that a session ended before it had an answer. */
const NO_RESULT = "without a result";

/** A reply's row, which tells how many of its calls nobody knows the end of. */
const several = (said: RowText, { missing }: CallGroup): RowText =>
  missing
    ? {
        ...said,
        mark: "look",
        details: [...(said.details ?? []), `${missing} ${NO_RESULT}`],
      }
    : said;

/** A call, with its state by all that was told of it alone, whatever became of its reply since. */
interface Told extends Call {
  told: CallState;
}

/** What both parts of a call's row share. */
interface Shown {
  row: CallRow;
  call: Told;
  theme: Theme;
  groups: CallGroups | undefined;
  shares: boolean;
}

/**
 * One of the two parts of a call's row. It reads where the call stands among
 * its reply's when it is drawn, which Pi does each frame: a call that another
 * followed draws nothing from then on, without anybody telling it. It is
 * laid out anew only when the width or where the call stands is another.
 */
class CallPart implements Component {
  private kept:
    | {
        known: string;
        group: CallGroup | undefined;
        key: string;
        lines: string[];
      }
    | undefined;
  private hung: Hung | undefined;
  /** The rows before what hangs here. */
  private head = 0;

  constructor(
    private readonly shown: Shown,
    private readonly part: "call" | "result",
    private made: Part,
  ) {}

  invalidate(): void {
    this.kept = undefined;
    this.hung?.invalidate();
  }

  /** What hangs here, made the first time it is needed. */
  private get body(): Hung | undefined {
    if (typeof this.made === "function") this.made = this.made();
    const { theme, call } = this.shown;
    if (this.made && !this.hung)
      this.hung = new Hung(theme, this.source, this.made, call.pad);
    return this.hung;
  }

  private get source(): RowSource {
    const { row, call } = this.shown;
    return typeof row.source === "function" ? row.source(call) : row.source;
  }

  private group(): CallGroup | undefined {
    const { groups, shares, call } = this.shown;
    return shares ? groups?.of(call.id) : undefined;
  }

  /** Whether the call draws itself whole: its own row is expanded, or one of its reply's, which is how a click on the one visible row opens them all. */
  private open(group: CallGroup | undefined): boolean {
    const { call, groups } = this.shown;
    if (group && groups?.toggle) return group.open;
    return (call.clicked ?? call.expanded) || group?.open === true;
  }

  /** One that runs by all that Pi says is lost once its reply is over: Pi has it wait for good. */
  private settle(group: CallGroup | undefined): CallState {
    const { call } = this.shown;
    const over =
      call.told === "runs" && (group ? !group.working : isLost(call.id));
    call.state = over ? "lost" : call.told;
    return call.state;
  }

  render(width: number): string[] {
    const { groups, call, row } = this.shown;
    const group = this.group();
    const state = this.settle(group);
    const hidden = row.hidden?.(call) === true;
    // `groups` tells an open group's calls apart by nothing but this key.
    const known = `${width} ${call.result === undefined} ${hidden} ${state} ${call.clicked}`;
    // One group is one object for as long as nothing of it changed
    // (`ReplyCalls`): what it says is only compared where it is another.
    if (this.kept?.known === known && this.kept.group === group)
      return this.kept.lines;
    const key = `${known} ${JSON.stringify(group)}`;
    if (this.kept?.key === key) {
      this.kept.group = group;
      return this.kept.lines;
    }
    const lines =
      hidden || (!group && groups?.dropped?.(call.id))
        ? []
        : this.draw(width, group);
    drew(
      this,
      lines.length === 0
        ? "nothing"
        : this.part === "call" && lines.length === this.head
          ? "closed"
          : "apart",
    );
    this.kept = { known, group, key, lines };
    return lines;
  }

  /** The call as a row of its own. */
  private alone(opened: boolean): RowText {
    const { row, call } = this.shown;
    const said = row.one(call, opened);
    return {
      ...markOf(call),
      ...said,
      ...(call.state === "lost"
        ? { details: [NO_RESULT, ...(said.details ?? [])] }
        : {}),
    };
  }

  private draw(width: number, group: CallGroup | undefined): string[] {
    const { row, call, theme } = this.shown;
    const { source } = this;
    this.head = 0;
    if (this.part === "result") {
      const lines = this.open(group) ? (this.body?.render(width) ?? []) : [];
      if (!row.parted || lines.length === 0) return [...lines];
      this.head = 1;
      return ["", ...lines];
    }
    if (this.open(group)) {
      const lines = openedRow(theme, source, this.alone(true), call.pad, width);
      this.head = lines.length;
      // What a refused call was given is of no use to anybody.
      return call.refused
        ? lines
        : [...lines, ...(this.body?.render(width) ?? [])];
    }
    if (group && !group.last) return [];
    const said =
      group && group.count > 1 && row.several
        ? {
            ...(group.working ? { mark: "runs" as const } : {}),
            ...several(row.several(group, call), group),
          }
        : this.alone(false);
    const lines = closedRow(theme, source, said, call.pad, width);
    this.head = lines.length;
    return lines;
  }

  /**
   * A click on what hangs here goes on to it, at its own place. Any other is
   * on the row: Pi would expand or fold this one call, and so leave a reply
   * open whose other rows are.
   */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const heard = this.onHung(event);
    if (heard || event.type !== "click" || event.button !== "left")
      return heard;
    const { groups, call } = this.shown;
    const group = this.group();
    // Pi opens a row by a click once it has a result, which this one never gets.
    if (!group && !call.result && call.state === "lost") {
      call.clicked = !this.open(group);
      return { handled: true };
    }
    // One that still runs has nothing to open, as in Pi.
    return (call.result || group?.working === false) &&
      group &&
      groups?.toggle?.(call.id)
      ? { handled: true }
      : undefined;
  }

  private onHung(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.hung || !this.open(this.group())) return undefined;
    const y = event.y - this.head;
    if (y < 0) return undefined;
    const result = this.hung.handleMouse({ ...event, y });
    if (result) this.kept = undefined;
    return result;
  }
}

/** Where a row's two parts find what they share, in the state Pi keeps of it. */
const CALL = "orcaCall";

/**
 * What Pi says of a call that does not fit its tool: which way, and all it
 * was given, as indented JSON that a log may have cut.
 */
const MISFIT =
  /^Validation failed for tool "([^"\n]*)":\n([\s\S]*?)\n\nReceived arguments:\n\{(?:\}|(?:\n {2}[^\n]*)*(?:\n\}|\s*… \[truncated[^\]\n]*\]))$/;
/** What Pi says of each call of a reply that was cut off at the model's limit. */
const CUT_OFF =
  /^Tool call "([^"\n]*)" was not executed: the response hit the output token limit, so its arguments may be truncated\. Re-issue the tool call with complete arguments\.$/;

/**
 * Pi's refusal of a call of `tool`, which then never ran, in words for the
 * user: Pi's are for the model, and repeat all it was given or tell it to try
 * again. Only a text that is Pi's from its first word to its last and names
 * the tool is one: a command may well print another's, and it ran.
 */
function refusalOf(text: string, tool: string): string | undefined {
  if (CUT_OFF.exec(text)?.[1] === tool)
    return "Not run: the model's reply reached its length limit";
  const [, named, breaches] = MISFIT.exec(text) ?? [];
  return named === tool
    ? `The model got the call wrong\n${breaches}`
    : undefined;
}

/** Whether the result of a call of `tool` is Pi's refusal of it. */
export const isRefusedCall = (content: unknown, tool: string): boolean =>
  refusalOf(textOf(content), tool) !== undefined;

/** The text of a result. */
const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content
        .flatMap((part) =>
          part?.type === "text" && typeof part.text === "string"
            ? [part.text]
            : [],
        )
        .join("\n")
    : "";

/**
 * How a tool draws whose call is a row of the chat's one grammar: closed one
 * line, opened all of it hung under that line, without Pi's box, which keeps
 * an empty row where nothing is drawn. With `groups` the calls of a reply
 * are one row, the last one's, and the others take no space; without it, or
 * a call that `shares` leaves out, each is its own.
 */
export function callRenderers(
  row: CallRow,
  groups?: CallGroups,
): Required<Renderers> {
  // biome-ignore lint/suspicious/noExplicitAny: Pi's context, whatever the tool's types.
  const callOf = (args: unknown, context: any, lost = false): Told => {
    const known: Told | undefined = context.state?.[CALL];
    const call = known ?? ({} as Told);
    const state: CallState = lost
      ? "lost"
      : context.isPartial
        ? "runs"
        : context.isError
          ? "failed"
          : "came";
    const expanded = context.expanded === true;
    if (call.expanded !== expanded) call.clicked = undefined;
    if (context.state) context.state[CALL] = call;
    return Object.assign(call, {
      id: String(context.toolCallId ?? ""),
      args: (typeof args === "object" && args !== null ? args : {}) as Record<
        string,
        unknown
      >,
      cwd: typeof context.cwd === "string" ? context.cwd : "",
      expanded,
      pad: typeof context.outputPad === "number" ? context.outputPad : 0,
      state,
      told: state,
    });
  };
  const shown = (call: Told, args: unknown, theme: Theme): Shown => ({
    row,
    call,
    theme,
    groups,
    shares: groups !== undefined && (row.shares?.(args) ?? true),
  });
  return {
    renderShell: "self",
    renderCall: (args, theme, context) => {
      const call = callOf(args, context);
      const mine = shown(call, args, theme);
      if (mine.shares)
        groups?.drawn?.(call.id, {
          expanded: call.expanded,
          waiting: call.state === "runs",
        });
      return new CallPart(
        mine,
        "call",
        row.call?.(args, theme, { ...context, lastComponent: undefined }, call),
      );
    },
    renderResult: (result, options, theme, context) => {
      const had = lostContent(result?.content);
      const call = callOf(context.args, context, had !== undefined);
      call.durationMs =
        typeof context.durationMs === "number" ? context.durationMs : undefined;
      const text = textOf(had ?? result?.content);
      const refusal =
        call.state === "failed" ? refusalOf(text, row.tool) : undefined;
      call.refused = refusal !== undefined;
      call.result = { text: refusal ?? text, details: result?.details };
      const mine = shown(call, context.args, theme);
      if (mine.shares && call.state === "came")
        groups?.noted?.(call.id, result?.details, context.args);
      // Asked of a lost call too, as of one that ended: a tool's renderer
      // may have a clock to stop.
      const part = row.result?.(
        had ? { ...result, content: had } : result,
        { ...options, expanded: true },
        theme,
        {
          ...context,
          expanded: true,
          lastComponent: undefined,
          ...(had ? { isError: false } : {}),
        },
        call,
      );
      return new CallPart(
        mine,
        "result",
        // What is shown of it is shown only once it is open, and then whole.
        had?.length === 0 ? undefined : part,
      );
    },
  };
}
