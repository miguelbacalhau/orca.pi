import type {
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { plainText } from "../layout/api.ts";
import {
  ChipLines,
  chip,
  chipFit,
  clipRows,
  type NoticeSource,
} from "../notice/api.ts";
import { ONE_DARK } from "../theme/api.ts";

/** The voice of the model's shell calls, in the shell mode's color. */
const SHELL: NoticeSource = {
  name: "shell",
  color: { hue: ONE_DARK.yellow, fallback: "warning" },
};

/** How a tool draws, whatever its arguments, details and state are. */
interface Renderers {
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

/** A command on one row: its first line, cut to fit, and how many lines follow. */
class CommandRow implements Component {
  constructor(
    private readonly theme: Theme,
    private readonly lead: string,
    private readonly lines: readonly string[],
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const { lead, room } = chipFit(this.lead, 0, width);
    const [first = "", ...rest] = this.lines;
    const count = rest.length
      ? ` +${rest.length} line${rest.length === 1 ? "" : "s"}`
      : "";
    const more = visibleWidth(count) * 2 < room ? count : "";
    const command = truncateToWidth(first, room - visibleWidth(more), "…");
    return clipRows(
      [
        lead +
          this.theme.fg("toolTitle", command) +
          (more && this.theme.fg("dim", more)),
      ],
      width,
    );
  }
}

/**
 * How a shell tool draws: the chip and its command on one row, with a `✕`
 * once it failed, and nothing of what it printed. Expanded, the whole command
 * and what `base` shows of the result. `base` is asked even when its drawing
 * is dropped, since it starts and stops the row's timer; it gets no component
 * back to reuse, as the last one may not have been its own.
 */
export function shellRenderers<R extends Renderers>(base: R): R {
  const drawn: Renderers = {
    renderCall: (args, theme, context) => {
      base.renderCall?.(args, theme, { ...context, lastComponent: undefined });
      const command = typeof args?.command === "string" ? args.command : "";
      const lines = plainText(command.trim().replace(/\t/g, "  ")).split("\n");
      const lead = `${chip(theme, SHELL)} ${context.isError ? `${theme.fg("error", "✕")} ` : ""}`;
      if (!context.expanded) return new CommandRow(theme, lead, lines);
      const [first = "", ...rest] = lines.map((line) =>
        theme.fg("toolTitle", line),
      );
      const timeout = args?.timeout
        ? theme.fg("muted", ` (timeout ${args.timeout}s)`)
        : "";
      return new ChipLines(lead, first + timeout, rest);
    },
    renderResult: (result, options, theme, context) => {
      const output = base.renderResult?.(result, options, theme, {
        ...context,
        lastComponent: undefined,
      });
      return options.expanded && output ? output : new Container();
    },
  };
  return { ...base, ...drawn };
}
