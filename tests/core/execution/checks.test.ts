import { describe, expect, it } from "vitest";
import { shellWord } from "../../../src/core/execution/api.ts";

describe("shellWord", () => {
  it("leaves a word alone that a shell reads as it is", () => {
    expect(shellWord("/repo/orca-two_files.1")).toBe("/repo/orca-two_files.1");
    expect(shellWord("--flag=a,b@c:d%e+f")).toBe("--flag=a,b@c:d%e+f");
  });
  it("quotes whatever a shell would split, expand or drop", () => {
    expect(shellWord("/my repo/it's $HOME `x`")).toBe(
      "'/my repo/it'\\''s $HOME `x`'",
    );
    expect(shellWord("")).toBe("''");
  });
});
