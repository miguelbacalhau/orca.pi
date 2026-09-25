import { describe, expect, it } from "vitest";
import type { ModeDefinition } from "../../../src/core/modal/types.ts";

describe("ModeDefinition color", () => {
  it("constrains color to ThemeColor, rejecting literal codes and unknown names", () => {
    // Typecheck-level fixture: each directive below is only satisfied while
    // `color` stays the imported `ThemeColor` union. Widening it to `string`
    // turns them into "unused '@ts-expect-error' directive" typecheck errors.
    const ansi: ModeDefinition = {
      name: "ansi",
      // @ts-expect-error a literal ANSI code is not a semantic ThemeColor
      color: "\x1b[34m",
      handleInput: () => {},
    };
    const unknownName: ModeDefinition = {
      name: "unknown-name",
      // @ts-expect-error "blue" is a paint name, not a member of ThemeColor
      color: "blue",
      handleInput: () => {},
    };

    expect(ansi.color).toBe("\x1b[34m");
    expect(unknownName.color).toBe("blue");
  });
});
