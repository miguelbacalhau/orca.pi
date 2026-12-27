import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Color, colorToRgb } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  AGENT_COLOR,
  GIT_COLOR,
  ONE_DARK,
  paint,
  TOOL_COLOR,
  themeColor,
} from "../../../src/core/theme/api.ts";

/** A theme stub that says which background it is designed for. */
function themeFor(appearance: "dark" | "light" | undefined): Theme {
  return { appearance } as unknown as Theme;
}

describe("themeColor", () => {
  it("passes a pi key through untouched", () => {
    expect(themeColor(themeFor("dark"), "error")).toBe("error");
    expect(themeColor(themeFor("light"), "error")).toBe("error");
  });

  it("draws a mode's own hue under a dark theme", () => {
    expect(themeColor(themeFor("dark"), GIT_COLOR)).toBe(ONE_DARK.orange);
  });

  it("draws the fallback under a light theme", () => {
    expect(themeColor(themeFor("light"), GIT_COLOR)).toBe("syntaxString");
    expect(
      themeColor(themeFor("light"), {
        hue: ONE_DARK.magenta,
        fallback: "customMessageLabel",
      }),
    ).toBe("customMessageLabel");
  });
});

describe("the rows' own colors", () => {
  /** The contrast of `color` on white, by WCAG 2. */
  const onWhite = (color: Color) => {
    const { r, g, b } = colorToRgb(color);
    const [red, green, blue] = [r, g, b].map((part) => {
      const share = part / 255;
      return share <= 0.03928
        ? share / 12.92
        : ((share + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 1.05 / (0.2126 * red + 0.7152 * green + 0.0722 * blue + 0.05);
  };

  it("read as text on a light terminal, where a label has no box around it", () => {
    for (const color of [TOOL_COLOR, AGENT_COLOR])
      expect(onWhite(color.fallback as Color)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("paint", () => {
  it("draws a pi key with fg and a concrete color with style", () => {
    const fg = vi.fn((_color: string, text: string) => `fg:${text}`);
    const style = vi.fn((text: string) => `style:${text}`);
    const theme = { fg, style } as unknown as Theme;

    expect(paint(theme, "accent", "a")).toBe("fg:a");
    expect(fg).toHaveBeenCalledWith("accent", "a");
    expect(paint(theme, ONE_DARK.blue, "b")).toBe("style:b");
    expect(style).toHaveBeenCalledWith("b", { fg: ONE_DARK.blue });
  });
});
