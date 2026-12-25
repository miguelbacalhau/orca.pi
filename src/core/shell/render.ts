import type {
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  truncateToWidth,
  visibleWidth,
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
import { ONE_DARK } from "../theme/api.ts";
import type { ShellGroup, ShellGroups } from "./groups.ts";

/** The voice of the model's shell calls, in the shell mode's color. */
const SHELL: NoticeSource = {
  name: "shell",
  color: { hue: ONE_DARK.yellow, fallback: "warning" },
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

/** What both parts of a call's row know of it, as Pi last told them. */
interface Row extends BoxState {
  theme: Theme;
  callId: string;
  groups: ShellGroups | undefined;
  expanded: boolean;
  /** Pi's state of the row, where the result's part says that it is there. */
  state: { shellResult?: boolean } | undefined;
}

/**
 * Whether the call draws itself whole: its own row is expanded, or one of its
 * reply's is, which is how a click on the one visible row opens them all.
 */
const open = (row: Row): boolean =>
  row.expanded || row.groups?.of(row.callId)?.open === true;

/**
 * The call's part of its row. It reads where the call stands among its
 * reply's when it is drawn, which Pi does each frame: a call that another
 * followed draws nothing from then on, without anybody telling it.
 */
class CallRow implements Component {
  constructor(
    private readonly row: Row,
    private readonly lines: readonly string[],
    private readonly timeout: string,
  ) {}

  private kept: { key: string; lines: string[] } | undefined;

  invalidate(): void {
    this.kept = undefined;
  }

  /** Drawn anew only when the width or where the call stands is another. */
  render(width: number): string[] {
    const { row } = this;
    const group = row.groups?.of(row.callId);
    if (!group && row.groups?.dropped?.(row.callId)) return [];
    const key = `${width} ${row.state?.shellResult === true} ${JSON.stringify(group)}`;
    if (this.kept?.key !== key)
      this.kept = { key, lines: this.draw(width, group) };
    return this.kept.lines;
  }

  private draw(width: number, group: ShellGroup | undefined): string[] {
    const row = this.row;
    const lines = this.lines;
    const { theme } = row;
    const mark = row.failed ? `${theme.fg("error", "✕")} ` : "";
    if (row.expanded || group?.open) {
      const [first = "", ...rest] = lines.map((line) =>
        theme.fg("toolTitle", line),
      );
      return boxRows(
        theme,
        row,
        [
          BOX_PADDING,
          new ChipLines(
            `${chip(theme, SHELL)} ${mark}`,
            first + this.timeout,
            rest,
          ),
          ...(row.state?.shellResult ? [] : [BOX_PADDING]),
        ],
        width,
      );
    }
    if (group && !group.last) return [];
    const alone = !group || group.count === 1;
    const { lead, margin, room } = chipFit(
      `${chip(theme, SHELL)} ${alone ? mark : ""}`,
      row.pad,
      width,
    );
    if (group && !alone && !group.working) {
      const failed = group.failed ? ` · ${group.failed} failed` : "";
      const said = truncateToWidth(
        `${group.count} commands${failed}`,
        room,
        "…",
      );
      return clipRows([margin + lead + theme.fg("dim", said)], width);
    }
    const count = alone ? "" : `${group.count} · `;
    const left = room - visibleWidth(count);
    const [first = "", ...rest] = lines;
    const more = rest.length
      ? ` +${rest.length} line${rest.length === 1 ? "" : "s"}`
      : "";
    const shown = visibleWidth(more) * 2 < left ? more : "";
    const command = truncateToWidth(
      first,
      Math.max(0, left - visibleWidth(shown)),
      "…",
    );
    return clipRows(
      [
        margin +
          lead +
          (count && theme.fg("dim", count)) +
          theme.fg("toolTitle", command) +
          (shown && theme.fg("dim", shown)),
      ],
      width,
    );
  }
}

/** The result's part: what the tool's own renderer shows of it, once the call is open. */
class OutputRows implements Component {
  constructor(
    private readonly row: Row,
    private readonly output: Component | undefined,
  ) {}

  private kept: { width: number; lines: string[] } | undefined;

  invalidate(): void {
    this.kept = undefined;
    this.output?.invalidate();
  }

  /** A long output is laid out once per width, not once per frame. */
  render(width: number): string[] {
    const { row } = this;
    if (!open(row) || row.groups?.dropped?.(row.callId)) return [];
    if (this.kept?.width !== width)
      this.kept = {
        width,
        lines: boxRows(
          this.row.theme,
          this.row,
          [...(this.output ? [this.output] : []), BOX_PADDING],
          width,
        ),
      };
    return this.kept.lines;
  }
}

/**
 * How a shell tool draws. A reply's calls are one row (`groups` says which
 * are one reply's; without it every call is alone): the last of them carries
 * it, the others draw nothing and take no space, which only a row that draws
 * itself can (`renderShell: "self"`). The row is the chip and one line, with
 * no box: the command when it is the only one, `7 · command` while the reply
 * goes on, a dim `7 commands · 1 failed` after it. Open, every call is the
 * whole command and what `base` shows of the result, in Pi's box.
 *
 * `base` is asked for the call even though its drawing is dropped, since it
 * starts and stops the row's timer, and always for the expanded result, the
 * only one shown. It gets no component back to reuse, as the last one was not
 * its own, and no `context` is kept, which leads to every row drawn before.
 */
export function shellRenderers<R extends Renderers>(
  base: R,
  groups?: ShellGroups,
): R {
  // biome-ignore lint/suspicious/noExplicitAny: Pi's context, whatever the tool's types.
  const rowOf = (theme: Theme, context: any): Row => ({
    theme,
    callId: String(context.toolCallId ?? ""),
    groups,
    expanded: context.expanded === true,
    state: context.state,
    pad: typeof context.outputPad === "number" ? context.outputPad : 0,
    partial: context.isPartial === true,
    failed: context.isError === true,
  });
  const drawn: Renderers = {
    renderCall: (args, theme, context) => {
      base.renderCall?.(args, theme, { ...context, lastComponent: undefined });
      const row = rowOf(theme, context);
      groups?.drawn?.(row.callId, {
        expanded: row.expanded,
        waiting: row.partial,
      });
      const command = typeof args?.command === "string" ? args.command : "";
      const lines = plainText(command.trim().replace(/\t/g, "  ")).split("\n");
      const timeout = args?.timeout
        ? theme.fg("muted", ` (timeout ${args.timeout}s)`)
        : "";
      return new CallRow(row, lines, timeout);
    },
    renderResult: (result, options, theme, context) => {
      const output = base.renderResult?.(
        result,
        { ...options, expanded: true },
        theme,
        { ...context, expanded: true, lastComponent: undefined },
      );
      if (context.state) context.state.shellResult = true;
      return new OutputRows(rowOf(theme, context), output);
    },
  };
  return { ...base, ...drawn, renderShell: "self" };
}
