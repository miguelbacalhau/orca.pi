import { describe, expect, it } from "vitest";
import {
  checkEdits,
  type RepoCheck,
} from "../../../src/workflows/orca/checks.ts";
import {
  lineDiff,
  undoneBy,
} from "../../../src/workflows/orca/doctor-edits.ts";
import { undoneSays } from "../../../src/workflows/orca/doctor-words.ts";

describe("lineDiff", () => {
  it("keeps every line and marks the edits", () => {
    expect(lineDiff("a\nb\nc\n", "a\nc\nd\n")).toBe("  a\n- b\n  c\n+ d");
  });
});

const none = {
  lost: [],
  back: [],
  moved: [],
  checks: [],
  reordered: false,
  unknown: [],
};

describe("what a proposal undoes of a script that was edited", () => {
  const undone = (proposed: string, installed: string, next: string) =>
    undoneBy({ setup: { proposed, installed } }, installed, null, next, []);

  it("is nothing while the edits are kept, whatever else is new", () => {
    expect(undone("a\nb\n", "a\nmine\n", "a\nmine\n")).toEqual(none);
    expect(
      undone("a\nb\n", "a\nmine\n", "#!/bin/sh\nnew\na\n\nmine\nmore"),
    ).toEqual(none);
    // Nothing was edited, so nothing can be undone.
    expect(undone("a\nb\n", "a\nb\n", "c\n")).toEqual(none);
    // Blank lines are nobody's edit.
    expect(undone("a\nb\n", "a\n\nb\n", "a\nb\n")).toEqual(none);
  });

  it("is each line that goes, comes back or is moved back", () => {
    expect(undone("a\nb\n", "a\nmine\n", "a\nb\n")).toEqual({
      ...none,
      lost: ["mine"],
      back: ["b"],
    });
    // The second copy of a line is an edit like any other.
    expect(undone("a\nb\n", "a\nb\na\n", "a\nb\n")).toEqual({
      ...none,
      lost: ["a"],
    });
    expect(undone("a\nb\na\n", "a\nb\n", "a\nb\na\n")).toEqual({
      ...none,
      back: ["a"],
    });
    // Only the order was changed, and is changed back.
    expect(undone("a\nb\nc\n", "b\na\nc\n", "a\nb\nc\n")).toEqual({
      ...none,
      moved: [expect.stringMatching(/^[ab]$/)],
    });
    expect(undone("a\nb\nc\n", "b\na\nc\n", "b\na\nnew\nc\n")).toEqual(none);
  });

  it("is unknown only where the script would change", () => {
    const unknown = (next: string | null) =>
      undoneBy({ setup: "unknown" }, "a\n", null, next, []).unknown;
    expect(unknown("b\n")).toEqual(["setup"]);
    expect(unknown("a")).toEqual([]);
    expect(unknown(null)).toEqual([]);
  });
});

describe("what a proposal undoes of checks that were edited", () => {
  const check = (id: string, run = `make ${id}`): RepoCheck => ({
    id,
    run,
    timeout: 30,
    gate: "phase",
  });
  const undone = (was: RepoCheck[], is: RepoCheck[], next: RepoCheck[]) =>
    undoneBy({ checks: checkEdits(was, is) }, null, is, null, next).checks;

  it("is one that is gone, back or another, under another name too", () => {
    const [a, b, c] = ["a", "b", "c"].map((id) => check(id));
    expect(undone([a, b], [a, c], [c, a, check("d")])).toEqual([]);
    expect(undone([a, b], [a], [a, b])).toEqual([{ how: "back", check: b }]);
    const renamed = check("again", b.run);
    expect(undone([a, b], [a], [a, renamed])).toEqual([
      { how: "back", check: renamed },
    ]);
    // Under the name of one that is there too.
    const taken = { ...a, run: b.run };
    expect(undone([a, b], [a], [taken])).toEqual([
      { how: "back", check: taken },
    ]);
    // The user's own new name for it is no return.
    expect(undone([a, b], [a, renamed], [a, renamed])).toEqual([]);
    expect(undone([a], [a, b], [a])).toEqual([{ how: "lost", check: b }]);
    const mine = check("a", "make a FAST=1");
    expect(undone([a], [mine], [mine])).toEqual([]);
    expect(undone([a], [mine], [a])).toEqual([
      { how: "altered", check: mine, to: a },
    ]);
    const reads = { ...check("e"), gate: "final" as const, paths: ["art"] };
    const { paths: _paths, ...always } = reads;
    expect(undone([], [reads], [always])).toEqual([
      { how: "altered", check: reads, to: always },
    ]);
    // None passed, so none is proposed and the installed ones stay.
    expect(undone([a], [a, b], [])).toEqual([]);
  });

  it("is the order alone in one line", () => {
    const [a, b, c] = ["a", "b", "c"].map((id) => check(id));
    const says = (was: RepoCheck[], is: RepoCheck[], next: RepoCheck[]) =>
      undoneSays(
        undoneBy({ checks: checkEdits(was, is) }, null, is, null, next),
      );
    expect(says([a, b, c], [c, a, b], [a, b, c])).toEqual([
      "**This would undo what was changed by hand:**\n\n- The checks run in another order than the one they were put in.",
    ]);
    // Kept, with one more among them, and never theirs.
    expect(says([a, b], [b, a], [b, c, a])).toEqual([]);
    expect(says([a, b], [a, b], [b, a])).toEqual([]);
  });

  it("is said by name, whatever the line holds", () => {
    expect(
      undoneSays({
        ...none,
        lost: ["  echo `date`"],
        checks: [{ how: "lost", check: check("b", "one\n  two") }],
      }),
    ).toEqual([
      "**This would undo what was changed by hand:**\n\n- The setup script loses a line that was added: `` echo `date` ``\n- A check that was added or changed is not among those proposed: `b (phase, 30s): one ⏎ two`",
    ]);
    expect(undoneSays(none)).toEqual([]);
  });
});
