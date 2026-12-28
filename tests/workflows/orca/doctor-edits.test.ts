import { describe, expect, it } from "vitest";
import {
  checkEdits,
  type RepoCheck,
} from "../../../src/workflows/orca/checks.ts";
import {
  checksCarried,
  editsAfter,
  editsForAgent,
  lineDiff,
  lineEdits,
  linesCarried,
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
    undoneBy(
      {
        setup: {
          proposed,
          installed,
          lines: lineEdits(proposed, installed),
        },
      },
      installed,
      null,
      next,
      [],
    );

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
    const unknown = (next: string | null, installed = "a\n") =>
      undoneBy({ setup: "unknown" }, installed, null, next, []).unknown;
    expect(unknown("b\n")).toEqual(["setup"]);
    expect(unknown("a")).toEqual([]);
    // What it has above the commands counts where it goes.
    expect(unknown("a", "#!/usr/bin/env bash\na\n")).toEqual([]);
    expect(unknown("a", "#!/bin/bash -e\na\n")).toEqual(["setup"]);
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
    // Nor does an empty line after its command make it another.
    const spaced = check("again", `${b.run}\n`);
    expect(undone([a, b], [a], [a, spaced])).toEqual([
      { how: "back", check: spaced },
    ]);
    // Also beside another check with its line, which stays as it is, and not
    // when that one alone goes on under another name.
    const twin = check("twin", `${b.run}\n`);
    expect(undone([a, b, twin], [a, twin], [a, twin, renamed])).toEqual([
      { how: "back", check: renamed },
    ]);
    expect(undone([a, b, twin], [a, twin], [a, renamed])).toEqual([]);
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
    // Said for the eye: the password is in what is approved below it alone.
    const [says] = undoneSays({
      ...none,
      lost: ["curl https://name:example@host.invalid/"],
      checks: [
        {
          how: "lost",
          check: check("c", "curl https://me:example@a.invalid/"),
        },
      ],
    });
    expect(says).toContain("`curl https://host.invalid/`");
    expect(says).toContain("curl https://a.invalid/`");
    expect(says).not.toContain("example");
  });
});

describe("what the setup agent is told of an edited script", () => {
  it("has a line as often as it was added or removed", () => {
    const text = "a\nb\nb\n";
    const lines = [
      { line: "b", by: 2 },
      { line: "c", by: -2 },
      { line: "d", by: -1 },
    ];
    expect(
      editsForAgent({ setup: { proposed: text, installed: text, lines } }),
    ).toEqual({ setup: { added: ["b", "b"], removed: ["c", "c", "d"] } });
  });
});

describe("the edits that outlive an install", () => {
  /** What is known after `installed` was edited, and `next` then put in its place. */
  const over = (
    before: Parameters<typeof lineEdits>[2],
    proposed: string,
    installed: string,
    next: string,
  ) =>
    linesCarried(
      { proposed, installed, lines: lineEdits(proposed, installed, before) },
      next,
    ).lines;

  it("are the lines that the new script leaves as they were made", () => {
    const first = over(undefined, "a\nb\n", "a\nmine\n", "a\nmine\nnew\n");
    expect(first).toEqual([
      { line: "mine", by: 1 },
      { line: "b", by: -1 },
    ]);
    // Nothing edited since: they go on, over as many installs as there are.
    const text = "a\nmine\nnew\n";
    expect(over(first, text, text, "mine\na\n")).toEqual(first);
    // Approved away, one of them is over, and the other is not.
    expect(over(first, text, text, "a\nnew\n")).toEqual([
      { line: "b", by: -1 },
    ]);
    expect(over(first, text, text, "a\nb\n")).toBeUndefined();
    // Taken back by hand, neither is one any more.
    expect(over(first, text, "a\nb\nnew\n", "a\nb\n")).toBeUndefined();
  });

  it("are as many of a line as are left", () => {
    // Two added and one approved away: the other is theirs still.
    const one = over(undefined, "a\n", "a\nb\nb\n", "a\nb\n");
    expect(one).toEqual([{ line: "b", by: 1 }]);
    expect(over(one, "a\nb\n", "a\nb\n", "a\n")).toBeUndefined();
    // Two removed and one back.
    expect(over(undefined, "a\nb\nb\n", "a\n", "a\nb\n")).toEqual([
      { line: "b", by: -1 },
    ]);
    // What Orca adds to theirs is not theirs.
    expect(over(undefined, "a\n", "a\nb\n", "b\na\nb\n")).toEqual(one);
  });

  it("are none of a line that was only moved", () => {
    expect(over(undefined, "a\nb\n", "b\na\n", "a\nb\n")).toBeUndefined();
    expect(over(undefined, "a\nb\n", "b\na\n", "b\na\n")).toBeUndefined();
  });

  it("are all of them, however many", () => {
    const old = Array.from({ length: 600 }, (_, i) => `old ${i}`).join("\n");
    expect(over(undefined, `${old}\na\n`, "a\n", "a\n")).toHaveLength(600);
  });

  it("are the checks that the new ones leave as they were made", () => {
    const check = (id: string, run = `make ${id}`): RepoCheck => ({
      id,
      run,
      timeout: 30,
      gate: "phase",
    });
    const [a, b, c] = ["a", "b", "c"].map((id) => check(id));
    const a2 = check("a", "make a FAST=1");
    const is = [a2, c];
    const edits = checkEdits([a, b], is);
    const carried = checksCarried(edits, is, [c, a2, check("d")]).checks;
    expect(carried).toEqual({
      added: [c],
      removed: [b],
      changed: [{ from: a, to: a2 }],
    });
    // Approved away: the removed one by its name or by its line.
    for (const back of [b, check("again", b.run), check("again", `${b.run}\n`)])
      expect(checksCarried(edits, is, [a, back])).toEqual({});
    // One that returns is one removal undone, of several with its line, and
    // its own rather than the first.
    const [one, two, twin] = ["one", "two", "twin"].map((id) => check(id, "x"));
    const both = checkEdits([one, two, twin], [twin]);
    for (const [back, gone] of [
      [one, two],
      [two, one],
    ])
      expect(checksCarried(both, [twin], [twin, back])).toEqual({
        checks: { added: [], removed: [gone], changed: [] },
      });
    // In whatever order, also as the one that stayed goes by another name.
    const other = check("other", "x");
    for (const proposed of [
      [one, other],
      [other, one],
    ])
      expect(checksCarried(both, [twin], proposed)).toEqual({
        checks: { added: [], removed: [two], changed: [] },
      });
    // Not touched since, they are known as before, and one that was put back
    // or taken out by hand as what was done to it last.
    expect(editsAfter(carried, checkEdits(is, is))).toEqual(carried);
    expect(editsAfter(carried, checkEdits(is, [a, b]))).toEqual({
      added: [b],
      removed: [c],
      changed: [{ from: a2, to: a }],
    });
  });
});
