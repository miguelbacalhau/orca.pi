import * as path from "node:path";
import {
  SkillInvocationMessageComponent,
  type Theme,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { plainText } from "../layout/api.ts";
import {
  BOX_PADDING,
  type BoxState,
  boxRows,
  ChipLines,
  chip,
  chipFit,
  clipRows,
  type NoticeSource,
} from "../notice/api.ts";
import { type CallGroup, type CallGroups, replyLine } from "../shell/api.ts";
import { GUIDANCE_COLOR, ONE_DARK } from "../theme/api.ts";

/** A skill's voice: its rows wear this chip. */
const SKILL: NoticeSource = { name: "skill", color: GUIDANCE_COLOR };

/** The voice of the model's reads of files. */
const READ: NoticeSource = {
  name: "read",
  color: { hue: ONE_DARK.blue, fallback: "mdLink" },
};

/** How a tool draws, whatever its arguments, details and state are. */
interface Renderers {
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

/** The skill a `read` call loads, named by its directory as pi names it. */
function skillRead(args: unknown): string | undefined {
  const { path: a, file_path: b } = (args ?? {}) as Record<string, unknown>;
  const file = b ?? a;
  if (typeof file !== "string" || path.basename(file) !== "SKILL.md")
    return undefined;
  // On one row, whatever the directory is called.
  return (
    plainText(path.basename(path.dirname(file)))
      .replace(/\s+/g, " ")
      .trim() || undefined
  );
}

/** Files Pi may draw as a picture under the row, which then has to name them. */
const PICTURE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;

/**
 * Whether a `read` call reads a file for itself, and so is one of its
 * reply's: not one that loads a skill, nor one of a picture, which keeps a
 * row of its own above what Pi draws of it.
 */
export function readsFile(name: string, args: unknown): boolean {
  if (name !== "read" || skillRead(args) !== undefined) return false;
  const { path: a, file_path: b } = (args ?? {}) as Record<string, unknown>;
  const file = b ?? a;
  return typeof file !== "string" || !PICTURE.test(file);
}

/** The file a call reads, in a line: its path, and the line it starts at. */
function fileOf(args: unknown): string {
  const {
    path: a,
    file_path: b,
    offset,
  } = (args ?? {}) as Record<string, unknown>;
  const file = b ?? a;
  if (typeof file !== "string") return "";
  return (
    plainText(file).replace(/\s+/g, " ") +
    (typeof offset === "number" ? `:${offset}` : "")
  );
}

/** What both parts of a read's row know of it, as Pi last told them. */
interface Row extends BoxState {
  theme: Theme;
  /** The skill it loads, if it loads one. */
  skill: string | undefined;
  /** Whether `base` draws its rows itself, box and all. */
  self: boolean;
  callId: string;
  /** Who says which reads are one reply's; without, each is Pi's box. */
  groups: CallGroups | undefined;
  /** The file, as the call names it, with where it begins to read. */
  file: string;
  expanded: boolean;
  /** Pi's state of the row, where the result's part says that it is there. */
  state: { readResult?: boolean } | undefined;
}

/**
 * One of the two parts of a read's row, which draws itself: a skill's is one
 * line without a box, which Pi's own shell cannot be. `inner` is what `base`
 * draws for the part.
 */
class ReadPart implements Component {
  constructor(
    private readonly row: Row,
    private readonly part: "call" | "result",
    inner: Component | (() => Component | undefined) | undefined,
  ) {
    if (typeof inner === "function") this.make = inner;
    else this.made = inner;
  }

  /** What `base` draws for the part: made when first drawn, where that costs. */
  private make: (() => Component | undefined) | undefined;
  private made: Component | undefined;
  private get inner(): Component | undefined {
    if (this.make) {
      this.made = this.make();
      this.make = undefined;
    }
    return this.made;
  }

  private kept: { key: string; lines: string[] } | undefined;

  invalidate(): void {
    this.kept = undefined;
    this.made?.invalidate();
  }

  /** A click on what `base` drew goes on to it, at its own place in the box. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const row = this.row;
    const inner = this.made;
    if (row.skill !== undefined || !inner?.handleMouse) return undefined;
    if (row.self) {
      this.kept = undefined;
      return inner.handleMouse(event);
    }
    const y = event.y - (this.part === "call" ? 1 : 0);
    const x = event.x - row.pad;
    const width = Math.max(1, event.width - 2 * row.pad);
    if (y < 0 || x < 0 || x >= width) return undefined;
    const result = inner.handleMouse({ ...event, x, y, width });
    // It may draw another thing now.
    this.kept = undefined;
    return result;
  }

  /** A long file is laid out once per width, not once per frame. */
  render(width: number): string[] {
    const row = this.row;
    const group = row.groups?.of(row.callId);
    if (!group && row.groups?.dropped?.(row.callId)) return [];
    const key = `${width} ${row.state?.readResult === true} ${JSON.stringify(group)}`;
    if (this.kept?.key !== key)
      this.kept = { key, lines: this.draw(width, group) };
    return this.kept.lines;
  }

  private draw(width: number, group: CallGroup | undefined): string[] {
    const row = this.row;
    const part = this.part;
    const { theme, skill } = row;
    const name = theme.fg("toolTitle", theme.bold(skill ?? "read"));
    // A skill that loaded is its name alone; opened or failed, all of it.
    if (skill !== undefined && !row.expanded && !row.failed) {
      if (part === "result") return [];
      // On one row, however long the name is.
      const { lead, margin, room } = chipFit(
        `${chip(theme, SKILL)} `,
        row.pad,
        width,
      );
      return clipRows(
        [margin + lead + truncateToWidth(name, room, "…")],
        width,
      );
    }
    // Another extension's rows that draw themselves need no box of ours.
    if (skill === undefined && row.self)
      return [...(this.inner?.render(width) ?? [])];
    // A reply's reads are one row, until one of them is opened.
    if (skill === undefined && row.groups && !row.expanded && !group?.open)
      return part === "result"
        ? []
        : replyLine(theme, READ, row, width, group, {
            text: row.file,
            all: (count) => `${count} files read`,
          });
    const shown =
      part === "call" && skill !== undefined
        ? new ChipLines(`${chip(theme, SKILL)} `, name)
        : this.inner;
    return boxRows(
      theme,
      row,
      part === "call"
        ? [
            BOX_PADDING,
            ...(shown ? [shown] : []),
            ...(row.state?.readResult ? [] : [BOX_PADDING]),
          ]
        : [...(shown ? [shown] : []), BOX_PADDING],
      width,
    );
  }
}

/**
 * How `read` draws. A call that loads a skill is the chip and the skill's
 * name on one line, with no box and nothing of the outcome; expanded or
 * failed, that title and what `base` shows of the result, in Pi's box. Any
 * other call is what `base` draws, in the same box: the row draws itself
 * (`renderShell: "self"`) only because the one line cannot be had otherwise,
 * and a test holds it equal to Pi's own. `base` gets no component back to
 * reuse, as the last one was not its own, and no `context` is kept.
 */
export function skillReadRenderers<R extends Renderers>(
  base: R,
  groups?: CallGroups,
): R {
  // biome-ignore lint/suspicious/noExplicitAny: Pi's context, whatever the tool's types.
  const rowOf = (theme: Theme, context: any): Row => ({
    theme,
    skill: skillRead(context.args),
    self: base.renderShell === "self",
    callId: String(context.toolCallId ?? ""),
    groups: base.renderShell === "self" ? undefined : groups,
    file: fileOf(context.args),
    expanded: context.expanded === true,
    state: context.state,
    pad: typeof context.outputPad === "number" ? context.outputPad : 0,
    partial: context.isPartial === true,
    failed: context.isError === true,
  });
  const drawn: Renderers = {
    renderCall: (args, theme, context) => {
      const row = rowOf(theme, { ...context, args });
      // Only what is one of a reply's reads: Pi asks again as a call runs.
      if (readsFile("read", args))
        row.groups?.drawn?.(row.callId, {
          expanded: row.expanded,
          waiting: row.partial,
        });
      return new ReadPart(
        row,
        "call",
        row.skill === undefined
          ? base.renderCall?.(args, theme, {
              ...context,
              lastComponent: undefined,
            })
          : undefined,
      );
    },
    renderResult: (result, options, theme, context) => {
      if (context.state) context.state.readResult = true;
      const row = rowOf(theme, context);
      const kept = { ...context, lastComponent: undefined };
      // A file of a reply's row is shown only once that is opened, and then
      // whole, whichever of its rows was the one opened: laid out when it is
      // first drawn, since coloring a file costs and most are never opened.
      if (row.groups !== undefined && row.skill === undefined)
        return new ReadPart(row, "result", () =>
          base.renderResult?.(result, { ...options, expanded: true }, theme, {
            ...kept,
            expanded: true,
          }),
        );
      return new ReadPart(
        row,
        "result",
        base.renderResult?.(result, options, theme, kept),
      );
    },
  };
  return { ...base, ...drawn, renderShell: "self" };
}

/** The label pi starts a `/skill:name` block with, as wide as the chip. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: SGR bold on and off are ESC [ 1 m and ESC [ 22 m.
const LABEL = /\x1b\[1m\[skill\]\x1b\[22m/;

const PLAIN = Symbol.for("orca.pi:skill-block-render");
type Render = SkillInvocationMessageComponent["render"];

/**
 * Puts the chip in place of the `[skill]` label of pi's `/skill:name` block.
 * Pi offers no renderer for that block, so its component's `render` is
 * wrapped, once per process however often the extension loads. Both are
 * seven columns, so nothing moves; a pi that labels it otherwise keeps its own.
 */
export function chipSkillBlocks(theme: Theme): void {
  const proto = SkillInvocationMessageComponent.prototype as {
    render: Render;
    [PLAIN]?: Render;
  };
  proto[PLAIN] ??= proto.render;
  const plain = proto[PLAIN];
  proto.render = function (this: SkillInvocationMessageComponent, width) {
    return plain
      .call(this, width)
      .map((row) => row.replace(LABEL, () => chip(theme, SKILL)));
  };
}
