import * as path from "node:path";
import {
  SkillInvocationMessageComponent,
  type Theme,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { ChipLines, chip, type NoticeSource } from "../notice/api.ts";
import { GUIDANCE_COLOR } from "../theme/api.ts";

/** A skill's voice: its rows wear this chip. */
const SKILL: NoticeSource = { name: "skill", color: GUIDANCE_COLOR };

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

/** The skill a `read` call loads, named by its directory as pi names it. */
function skillRead(args: unknown): string | undefined {
  const { path: a, file_path: b } = (args ?? {}) as Record<string, unknown>;
  const file = b ?? a;
  if (typeof file !== "string" || path.basename(file) !== "SKILL.md")
    return undefined;
  return path.basename(path.dirname(file)) || undefined;
}

/**
 * How `read` draws: a call that loads a skill as the chip and the skill's
 * name, an empty row and one line of outcome, the shape of an objective
 * tool's rows, and any other call as `base` does. An error or an expanded row
 * shows what `base` shows of the result, which starts with its own empty row.
 */
export function skillReadRenderers<R extends Renderers>(base: R): R {
  const drawn: Renderers = {
    renderCall: (args, theme, context) => {
      const name = skillRead(args);
      return name === undefined && base.renderCall
        ? base.renderCall(args, theme, context)
        : new ChipLines(
            `${chip(theme, SKILL)} `,
            theme.fg("toolTitle", theme.bold(name ?? "read")),
          );
    },
    renderResult: (result, options, theme, context) =>
      base.renderResult &&
      (skillRead(context.args) === undefined ||
        options.expanded ||
        context.isError)
        ? base.renderResult(result, options, theme, context)
        : new Text(
            `\n${theme.fg("muted", options.isPartial ? "Loading…" : "Loaded")}`,
            0,
            0,
          ),
  };
  return { ...base, ...drawn };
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
