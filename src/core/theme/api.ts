/**
 * Mode colors: a pi theme key, or a hue of a mode's own that no pi key
 * carries, and `themeColor`/`paint` to resolve and draw either. Shared by the
 * modal substrate, notices, and every mode's rendering; a pure library that
 * registers nothing.
 */
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { type Color, parseColor } from "@earendil-works/pi-tui";

/**
 * One Dark's hues, the palette each mode's own color is picked from. Pi
 * rejects a theme file whose `colors` holds a key it does not define, so a
 * mode's hue lives here rather than in `themes/onedark.json`.
 */
export const ONE_DARK = {
  red: parseColor("#e06c75"),
  orange: parseColor("#d19a66"),
  yellow: parseColor("#e5c07b"),
  green: parseColor("#98c379"),
  blue: parseColor("#61afef"),
  cyan: parseColor("#56b6c2"),
  magenta: parseColor("#c678dd"),
  pink: parseColor("#ff87af"),
  mint: parseColor("#5fd7af"),
} as const;

/**
 * A mode's own color, beyond pi's closed `ThemeColor` set: `hue` under a
 * dark theme, so each mode reads apart without borrowing a key pi paints
 * something else with, and `fallback` under a light theme, where One Dark's
 * hues are too pale to read: a pi key every theme defines, or a darker hue
 * where no key is both readable and free.
 */
export interface CustomModeColor {
  hue: Color;
  fallback: Ink;
}

/** A pi theme key, or a mode's own hue with its fallback. */
export type ModeColor = ThemeColor | CustomModeColor;

/** What a `ModeColor` draws with under a theme: a pi key or a concrete color. */
export type Ink = ThemeColor | Color;

/**
 * Git's color: the git mode's box and its rows, and every branch name wherever
 * it is drawn — the footer, the git view, Orca's runs and items. Orange,
 * else pi's string color.
 */
export const GIT_COLOR: CustomModeColor = {
  hue: ONE_DARK.orange,
  fallback: "syntaxString",
};

/**
 * Health's color: its mode's box, its view and its rows among the
 * notifications, apart from Orca's own voice. Green, else pi's success color; what is wrong is
 * still said in the colors of its level.
 */
export const HEALTH_COLOR: CustomModeColor = {
  hue: ONE_DARK.green,
  fallback: "success",
};

/**
 * The color of guidance the model was given: the SKILL and RULES chips. No
 * mode's own. Mint, else pi's type color.
 */
export const GUIDANCE_COLOR: CustomModeColor = {
  hue: ONE_DARK.mint,
  fallback: "syntaxType",
};

/** The user's own color in the chat, which is insert mode's: blue, else pi's link color. */
export const USER_COLOR: CustomModeColor = {
  hue: ONE_DARK.blue,
  fallback: "mdLink",
};

/**
 * The color of the agent's everyday tools in the chat (`Read`, `Write`,
 * `Shell`, `Skill`, `Rule`, `File`): a blue-grey that stays behind what the
 * user said and what came of the work. No mode's own.
 */
export const TOOL_COLOR: CustomModeColor = {
  hue: parseColor("#7f91ab"),
  fallback: parseColor("#5b6b82"),
};

/**
 * The color of an agent's rows in the chat (`Agent`, `Web`): the agents
 * mode's pink, and under a light theme a dark one, since the key that mode
 * falls back to is too pale for a label without a box around it.
 */
export const AGENT_COLOR: CustomModeColor = {
  hue: ONE_DARK.pink,
  fallback: parseColor("#a82e6b"),
};

/**
 * What `color` draws with under `theme`: a pi key as is, a mode's own hue
 * under a dark theme, and its fallback under a light one. Draw the result
 * with `paint`.
 *
 * The color policy the rest of the package follows: `muted` is secondary
 * text and metadata (timestamps, counts, models, descriptions); `dim` is
 * decoration only (separators, borders, placeholders, empty states). An
 * empty state is `dim`, never `warning`. Green (`success`) means done, but for
 * `HEALTH_COLOR`, and a branch name is always `GIT_COLOR`.
 */
export function themeColor(theme: Theme, color: ModeColor): Ink {
  if (typeof color === "string") return color;
  return theme.appearance === "light" ? color.fallback : color.hue;
}

/**
 * `text` in `ink`: a pi key through `theme.fg`, a concrete color through
 * `theme.style`, which converts it to what the terminal supports.
 */
export function paint(theme: Theme, ink: Ink, text: string): string {
  return typeof ink === "string"
    ? theme.fg(ink, text)
    : theme.style(text, { fg: ink });
}
