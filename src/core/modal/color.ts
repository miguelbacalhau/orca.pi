import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { ModeColor } from "./types.ts";

/**
 * The theme key `color` draws with under `theme`: a pi key as is, a mode's
 * own key when the theme defines it, and its fallback otherwise — `theme.fg`
 * throws on a key the theme lacks.
 */
export function themeColor(theme: Theme, color: ModeColor): ThemeColor {
  if (typeof color === "string") return color;
  const key = color.key as ThemeColor;
  try {
    theme.getFgAnsi(key);
    return key;
  } catch {
    return color.fallback;
  }
}
