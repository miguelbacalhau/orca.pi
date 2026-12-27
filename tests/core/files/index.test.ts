import {
  createEditToolDefinition,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { beforeAll, expect, it } from "vitest";
import files from "../../../src/core/files/index.ts";
import type { Renderers } from "../../../src/core/shell/api.ts";
import { resumed } from "../shell/resumed.ts";

beforeAll(() => initTheme("dark"));

const write = (path: string, error?: boolean) => ({
  name: "write",
  args: { path, content: "x" },
  ...(error === undefined ? {} : { error }),
});
const edit = (path: string, error?: boolean) => ({
  ...write(path, error),
  name: "edit",
  args: { path, edits: [] },
});
const screen = (...calls: ReturnType<typeof write>[]) =>
  resumed(files, [calls]).screen();

it("counts no change of a call whose result the session never had", () => {
  expect(screen(write("new.ts", false), write("other.ts"))).toEqual([
    "",
    " Write  ! new.ts · 1 change · 1 without a result",
  ]);
  expect(screen(write("new.ts"), write("other.ts"))).toEqual([
    "",
    " Write  ! 2 changes · 2 without a result",
  ]);
  // Said on a narrow screen too, in the rows that takes.
  const narrow = resumed(files, [[write("a", true), write("b")]]).screen(20);
  expect(narrow.join(" ").replace(/\s+/g, " ")).toBe(
    " Write ! 2 changes · 1 failed · 1 without a result",
  );
  // Nothing runs there, though Pi never had a result.
  expect(screen(write("new.ts"))).toEqual([
    "",
    " Write  ! new.ts · without a result",
  ]);
});

it("opens a reply by a click on its row, also where that call has no result", () => {
  const chat = resumed(files, [[write("a", false), write("b")]]);
  const closed = chat.screen();
  expect(chat.click(1)).toMatchObject({ handled: true });
  expect(chat.screen()).toContain(" Write  ! b · without a result");
  chat.click(1);
  expect(chat.screen()).toEqual(closed);
});

it("keeps what was clicked open as another tool is first drawn", () => {
  const chat = resumed(files, [[write("a", false)]]);
  chat.click(0);
  const open = chat.screen();
  expect(open).toContain("          x");
  chat.reply([edit("b", false)]);
  expect(chat.screen().slice(0, open.length)).toEqual(open);
});

it("keeps a failed write apart from an edit that another extension draws", () => {
  const theirs = {
    ...createEditToolDefinition("/r"),
    renderCall: () => new Text("theirs", 0, 0),
    renderResult: () => new Text("saved", 0, 0),
  };
  // Loaded after Orca, or before it: then Orca is not asked, or in vain.
  for (const first of ["after", "unasked", "asked"] as const) {
    const shown = resumed(
      files,
      [[write("new.ts", true), edit("other.ts", false)]],
      { edit: theirs },
      first,
    ).screen();
    expect(shown).toContain(" Write  ✕ new.ts · Permission denied");
    expect(shown.join("\n")).toContain("theirs");
  }
});

it("keeps it apart from the one edit that another extension draws", () => {
  const edits = {
    edit: ({ renderCall, renderResult, ...rest }: Renderers) => ({
      ...rest,
      renderCall: (...given: Parameters<NonNullable<typeof renderCall>>) =>
        given[0].path === "other.ts"
          ? new Text("theirs", 0, 0)
          : renderCall?.(...given),
      renderResult: (...given: Parameters<NonNullable<typeof renderResult>>) =>
        given[3].args.path === "other.ts"
          ? new Text("saved", 0, 0)
          : renderResult?.(...given),
    }),
  };
  const shown = resumed(
    files,
    [
      [edit("first.ts", false)],
      [write("new.ts", true), edit("third.ts", false), edit("other.ts", false)],
      [write("last.ts", true), edit("other.ts", false)],
    ],
    edits,
  ).screen();
  expect(shown).toContain(" Write    first.ts");
  expect(shown).toContain(" Write    third.ts · 1 change · 1 failed");
  expect(shown).toContain(" Write  ✕ last.ts · Permission denied");
  expect(shown.filter((row) => row === "theirs")).toHaveLength(2);
});

it("keeps it apart from an edit that another extension draws once it is over", () => {
  const edits = {
    edit: ({ renderCall, ...rest }: Renderers) => ({
      ...rest,
      renderCall: (...given: Parameters<NonNullable<typeof renderCall>>) =>
        given[2].isPartial ? renderCall?.(...given) : new Text("theirs", 0, 0),
      renderResult: () => new Text("saved", 0, 0),
    }),
  };
  expect(
    resumed(
      files,
      [[write("new.ts", true), edit("other.ts", false)]],
      edits,
    ).screen(),
  ).toContain(" Write  ✕ new.ts · Permission denied");
});
