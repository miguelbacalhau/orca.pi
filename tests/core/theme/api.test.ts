import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
  GIT_COLOR,
  ONE_DARK,
  paint,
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
