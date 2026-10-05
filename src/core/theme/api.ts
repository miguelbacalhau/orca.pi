/**
 * Mode colors: a pi theme key, or a key of a mode's own that the active theme
 * may lack, and `themeColor` to resolve either to the key it draws with.
 * Shared by the modal substrate, notices, and every mode's rendering; a pure
 * library that registers nothing.
 */
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";

/**
 * A theme key of a mode's own, beyond pi's closed `ThemeColor` set. Pi's
 * loader keeps every entry of a theme's `colors`, so a theme can give each
 * mode a hue without borrowing a key pi paints something else with. Under a
 * theme without the key — pi's built-ins, anyone else's — the mode draws in
 * `fallback`, a pi key every theme defines.
 */
export interface CustomModeColor {
  key: string;
  fallback: ThemeColor;
}

/** A pi theme key, or a mode's own key with its fallback. */
export type ModeColor = ThemeColor | CustomModeColor;

/**
 * Git's color: the git mode's box and chip, and every branch name wherever
 * it is drawn — the footer, the git view, Orca's runs and items. Orange:
 * the `modeGit` key its themes define, else pi's string color.
 */
export const GIT_COLOR: CustomModeColor = {
  key: "modeGit",
  fallback: "syntaxString",
};

/**
 * The theme key `color` draws with under `theme`: a pi key as is, a mode's
 * own key when the theme defines it, and otherwise its fallback — `theme.fg`
 * throws on a key the theme lacks.
 *
 * The color policy the rest of the package follows: `muted` is secondary
 * text and metadata (timestamps, counts, models, descriptions); `dim` is
 * decoration only (separators, borders, placeholders, empty states). An
 * empty state is `dim`, never `warning`. Green (`success`) means done, and a
 * branch name is always `GIT_COLOR`.
 */
export function themeColor(theme: Theme, color: ModeColor): ThemeColor {
  if (typeof color === "string") return color;
  return Object.hasOwn(theme.colors, color.key)
    ? (color.key as ThemeColor)
    : color.fallback;
}
