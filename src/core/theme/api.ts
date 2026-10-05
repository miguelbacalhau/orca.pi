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
 * the first of `fallback` that reads apart from `accent`, `success`, and
 * `error` there, or the last when none does.
 */
export interface CustomModeColor {
  key: string;
  fallback: readonly [ThemeColor, ...ThemeColor[]];
}

/** A pi theme key, or a mode's own key with its fallbacks. */
export type ModeColor = ThemeColor | CustomModeColor;

/**
 * Git's color: the git mode's box and chip, and every branch name wherever
 * it is drawn — the footer, the git view, Orca's runs and items. Orange
 * where pi's themes have it, else a hue no status color claims.
 */
export const GIT_COLOR: CustomModeColor = {
  key: "modeGit",
  fallback: ["syntaxString", "warning"],
};

/** The keys a mode's fallback must not look like: they already mean something. */
const RESERVED: readonly ThemeColor[] = ["accent", "success", "error"];

/**
 * The theme key `color` draws with under `theme`: a pi key as is, a mode's
 * own key when the theme defines it, and otherwise the first fallback whose
 * escape differs from every reserved key's — `theme.fg` throws on a key the
 * theme lacks.
 *
 * The color policy the rest of the package follows: `muted` is secondary
 * text and metadata (timestamps, counts, models, descriptions); `dim` is
 * decoration only (separators, borders, placeholders, empty states). An
 * empty state is `dim`, never `warning`. Green (`success`) means done, and a
 * branch name is always `GIT_COLOR`.
 */
export function themeColor(theme: Theme, color: ModeColor): ThemeColor {
  if (typeof color === "string") return color;
  const key = color.key as ThemeColor;
  try {
    theme.getFgAnsi(key);
    return key;
  } catch {
    const ansi = (candidate: ThemeColor) => {
      try {
        return theme.getFgAnsi(candidate);
      } catch {
        return undefined;
      }
    };
    const taken = new Set(RESERVED.map(ansi));
    return (
      color.fallback.find((candidate) => {
        const drawn = ansi(candidate);
        return drawn !== undefined && !taken.has(drawn);
      }) ?? color.fallback[color.fallback.length - 1]
    );
  }
}
