import { describe, expect, it } from "vitest";
import { verifyAgent } from "../../src/agents/verify.ts";

describe("the verify agent", () => {
  const prompt = verifyAgent.systemPrompt.replace(/\s+/g, " ");

  it("takes a builder's report as reported, and the code from the code", () => {
    expect(prompt).toContain("reported, not proven");
    expect(prompt).toContain("as far as no later turn or phase changed");
    expect(prompt).toContain("it says nothing of what came in");
    expect(prompt).toContain(
      "Whatever it says about the code you judge from the code",
    );
    expect(prompt).toContain("Do not repeat what a report records, unless");
    expect(prompt).toContain("do not run those again");
  });

  it("never fails an entry whose text it lost, and has the file to read it in again", () => {
    expect(prompt).toContain("read `brief.md` again");
    expect(prompt).toContain("Only when that fails too is an entry `unread`");
    expect(prompt).toContain("never return a blocker or a conflict for that");
  });

  it("is told to try what the builder did not, and that nothing to run fails nothing", () => {
    expect(prompt).toContain("Then try to break the delivery");
    expect(prompt).toContain("that no report covers");
    expect(prompt).toContain("is no failure by itself");
    expect(prompt).toContain("make that one look yourself");
    expect(prompt).toContain("A look that is missing fails no entry by itself");
    expect(prompt).toContain("`trying` when it rests on what you ran");
  });

  it("is told what its shell is for, and that it changes and leaves nothing", () => {
    expect(prompt).toContain("The shell is for looking and trying");
    expect(prompt).toContain("Never edit, create or delete a file");
    expect(prompt).toContain("switch or create a branch, or alter a ref");
    expect(prompt).toContain("Leave nothing behind");
    expect(prompt).toContain(
      "Never create, comment on or change anything in an issue tracker",
    );
    expect(prompt).toContain("Leave nothing running");
    expect(prompt).toContain("an MCP server's as for the shell");
    expect(prompt).toContain("Ending your turn is your answer");
  });
});
