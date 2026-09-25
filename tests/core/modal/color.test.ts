import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { themeColor } from "../../../src/core/modal/color.ts";

/** A theme that defines exactly `keys`, throwing like pi's on any other. */
function themeWith(...keys: string[]): Theme {
  return {
    getFgAnsi: (color: string) => {
      if (!keys.includes(color))
        throw new Error(`Unknown theme color: ${color}`);
      return "";
    },
  } as unknown as Theme;
}

describe("themeColor", () => {
  it("passes a pi key through untouched", () => {
    expect(themeColor(themeWith(), "error")).toBe("error");
  });

  it("draws a mode's own key when the theme defines it", () => {
    const color = { key: "modeGit", fallback: "accent" } as const;
    expect(themeColor(themeWith("modeGit"), color)).toBe("modeGit");
  });

  it("falls back when the theme lacks the key", () => {
    const color = { key: "modeGit", fallback: "accent" } as const;
    expect(themeColor(themeWith("modeOrca"), color)).toBe("accent");
  });
});
