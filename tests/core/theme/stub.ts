/**
 * Helpers for theme stubs: a stub's `fg` names the role it draws, so a stub's
 * `style` draws a concrete color through that same `fg` under the color's
 * name, and a test asserts on `blue` as it asserts on `accent`.
 */
import type { ThemeColor, ThemeStyle } from "@earendil-works/pi-coding-agent";
import type { Color } from "@earendil-works/pi-tui";
import {
  AGENT_COLOR,
  ONE_DARK,
  TOOL_COLOR,
} from "../../../src/core/theme/api.ts";

/** A pi key as is, a One Dark hue by its palette name, the rows' own as `tool` and `darkpink`. */
export function inkName(ink: ThemeColor | Color): string {
  if (typeof ink === "string") return ink;
  if (ink === TOOL_COLOR.hue || ink === TOOL_COLOR.fallback) return "tool";
  if (ink === AGENT_COLOR.fallback) return "darkpink";
  const named = Object.entries(ONE_DARK).find(([, hue]) => hue === ink);
  if (named === undefined) throw new Error("not a hue of ours");
  return named[0];
}

/** A stub `style` that draws its foreground through `fg`, by name. */
export function styleThrough(
  fg: (color: string, text: string) => string,
): (text: string, options: ThemeStyle) => string {
  return (text, options) =>
    options.fg === undefined ? text : fg(inkName(options.fg), text);
}
