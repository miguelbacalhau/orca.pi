import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { GIT_COLOR, themeColor } from "../../../src/core/theme/api.ts";

/**
 * A theme that defines exactly the keys of `ansi`, each drawing with its
 * escape there, and throws like pi's on any other.
 */
function themeWith(ansi: Record<string, string>): Theme {
  return {
    getFgAnsi: (color: string) => {
      if (!Object.hasOwn(ansi, color))
        throw new Error(`Unknown theme color: ${color}`);
      return ansi[color];
    },
  } as unknown as Theme;
}

/** Pi's reserved keys, each a hue of its own. */
const reserved = { accent: "purple", success: "green", error: "red" };

describe("themeColor", () => {
  it("passes a pi key through untouched", () => {
    expect(themeColor(themeWith({}), "error")).toBe("error");
  });

  it("draws a mode's own key when the theme defines it", () => {
    const color = { key: "modeGit", fallback: ["accent"] } as const;
    expect(themeColor(themeWith({ modeGit: "orange" }), color)).toBe("modeGit");
  });

  it("falls back to the first key that reads apart from accent, success, and error", () => {
    const color = {
      key: "modeOrca",
      fallback: ["customMessageLabel", "thinkingXhigh", "thinkingHigh"],
    } as const;
    const theme = (labels: Record<string, string>) =>
      themeWith({ ...reserved, ...labels });
    expect(
      themeColor(
        theme({ customMessageLabel: "magenta", thinkingXhigh: "pink" }),
        color,
      ),
    ).toBe("customMessageLabel");
    // Pi's dark theme: its label is its accent.
    expect(
      themeColor(
        theme({ customMessageLabel: "purple", thinkingXhigh: "pink" }),
        color,
      ),
    ).toBe("thinkingXhigh");
    // A candidate the theme lacks is passed over too.
    expect(
      themeColor(
        themeWith({
          ...reserved,
          customMessageLabel: "purple",
          thinkingHigh: "violet",
        }),
        color,
      ),
    ).toBe("thinkingHigh");
  });

  it("draws the last fallback when every one collides", () => {
    expect(
      themeColor(
        themeWith({ ...reserved, syntaxString: "green", warning: "red" }),
        GIT_COLOR,
      ),
    ).toBe("warning");
  });
});
