import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { GIT_COLOR, themeColor } from "../../../src/core/theme/api.ts";

/** A theme whose `colors` are exactly `colors`, like pi's loaded theme. */
function themeWith(colors: Record<string, string>): Theme {
  return { colors } as unknown as Theme;
}

describe("themeColor", () => {
  it("passes a pi key through untouched", () => {
    expect(themeColor(themeWith({}), "error")).toBe("error");
  });

  it("draws a mode's own key when the theme defines it", () => {
    expect(themeColor(themeWith({ modeGit: "orange" }), GIT_COLOR)).toBe(
      "modeGit",
    );
    // The terminal's default color is a definition too.
    expect(themeColor(themeWith({ modeGit: "" }), GIT_COLOR)).toBe("modeGit");
  });

  it("draws the fallback when the theme lacks the key", () => {
    // Pi's built-in themes: no mode keys, whatever the fallback looks like.
    expect(
      themeColor(themeWith({ accent: "violet", syntaxString: "orange" }), {
        key: "modeOrca",
        fallback: "customMessageLabel",
      }),
    ).toBe("customMessageLabel");
    expect(themeColor(themeWith({}), GIT_COLOR)).toBe("syntaxString");
  });
});
