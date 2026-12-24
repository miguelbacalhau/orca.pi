import {
  type Component,
  type Terminal,
  Text,
  type TUI,
  TuiAltScreen,
  VStack,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-coding-agent", () => ({
  getMarkdownTheme: () => {
    const same = (text: string) => text;
    return {
      heading: same,
      link: same,
      linkUrl: same,
      code: same,
      codeBlock: same,
      codeBlockBorder: same,
      quote: same,
      quoteBorder: same,
      hr: same,
      listBullet: same,
      bold: same,
      italic: same,
      strikethrough: same,
      underline: same,
    };
  },
}));

import type { Theme } from "@earendil-works/pi-coding-agent";
import { createChatViewport } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js";
import {
  beside,
  split,
  standsBeside,
  Viewer,
} from "../../../src/core/modal/viewer.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

/** A terminal that only has a size. */
function terminal(columns: number, rows: number): Terminal {
  return {
    columns,
    rows,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    drainInput: async () => {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };
}

const lines = (name: string, count: number) =>
  new Text(
    Array.from({ length: count }, (_, i) => `${name} ${i + 1}`).join("\n"),
    0,
    0,
  );

/** A frame without its colours. */
const plain = (rows: readonly string[]) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the escape is what is taken out
  rows.map((row) => row.replace(/\x1b\[[0-9;]*m|\x1b\]8;;[^\x07]*\x07/g, ""));

/**
 * Pi's fullscreen screen, laid out by the installed Pi's own factory, which
 * its package does not export: when an upgrade lays it out another way, the
 * tests of `beside` say so.
 */
function pi(columns = 160, rows = 20) {
  const tui = new TuiAltScreen(terminal(columns, rows));
  const none: Component = { render: () => [], invalidate() {} };
  const { root, transcript } = createChatViewport({
    document: lines("chat", 60),
    pendingMessages: none,
    status: none,
    editor: lines("dock", 2),
    footer: none,
  });
  tui.setLayoutRoot(root);
  const inner = tui as unknown as {
    layoutRoot?: Component;
    altScreenActive: boolean;
    contentChanged: boolean;
    doRender(): void;
  };
  const held = () => inner.layoutRoot;
  /** The frame Pi would write: laid out, as on its alternate screen. */
  const frame = () => {
    inner.altScreenActive = true;
    inner.contentChanged = true;
    inner.doRender();
    return plain(tui.getScreenLines());
  };
  return {
    tui: tui as unknown as TUI,
    screen: tui,
    transcript,
    root,
    held,
    frame,
  };
}

const doc = (id: string, rows = 50) => ({
  id,
  title: `Title of ${id}`,
  text: Array.from({ length: rows }, (_, i) => `${id} row ${i + 1}`).join(
    "\n\n",
  ),
  status: "status",
});

function viewer() {
  return new Viewer(() => theme, "hint");
}

describe("split", () => {
  it("gives no column where the chat would be under 80 columns", () => {
    expect(split(124)).toBeUndefined();
    expect(split(125)).toEqual({ chat: 80, panel: 44 });
  });
  it("gives the document two fifths, and never over 100 columns", () => {
    expect(split(160)).toEqual({ chat: 95, panel: 64 });
    expect(split(251)).toEqual({ chat: 150, panel: 100 });
    expect(split(400)).toEqual({ chat: 299, panel: 100 });
  });
});

describe("the pinned Pi", () => {
  it("still keeps its fullscreen root where the column looks for it", () => {
    const { held, root, tui } = pi();
    expect(tui.mode).toBe("fullscreen");
    expect(held()).toBe(root);
  });
});

describe("beside", () => {
  it("draws the document right of the transcript, above a dock of full width", () => {
    const { tui, frame: draw } = pi();
    const view = viewer();
    view.show(doc("plan"));
    expect(beside(tui, { component: view.column, panel: 64 })).toBe(true);
    expect(standsBeside(tui)).toBe(true);
    const frame = draw();
    expect(frame).toHaveLength(20);
    expect(frame[0]).toMatch(/^chat \d+ +│ Title of plan/);
    expect(frame[0]?.indexOf("│")).toBe(95);
    expect(frame[1]).toContain("status · hint");
    expect(frame[2]).toContain("plan row 1");
    // Pi's dock keeps three rows for its editor.
    expect(frame[16]).toMatch(/^chat 60 +│/);
    expect(frame[17]?.trimEnd()).toBe("dock 1");
    for (const row of frame) expect(visibleWidth(row)).toBeLessThanOrEqual(160);
  });

  it("draws as Pi's own root where Pi prints it: no document goes to the scrollback", () => {
    const { tui, root, held } = pi();
    const view = viewer();
    view.show(doc("plan"));
    beside(tui, { component: view.column, panel: 64 });
    const printed = held()?.render(160) ?? [];
    expect(printed).toEqual(root.render(160));
    expect(printed.join("\n")).not.toContain("plan row");
  });

  it("drops what was selected in the transcript, which wraps anew", () => {
    const { tui, screen } = pi();
    const reset = vi.spyOn(screen, "resetTextSelection");
    const view = viewer();
    beside(tui, { component: view.column, panel: 64 });
    expect(reset).toHaveBeenCalledTimes(1);
    beside(tui, undefined);
    expect(reset).toHaveBeenCalledTimes(2);
    beside(tui, undefined);
    expect(reset).toHaveBeenCalledTimes(2);
  });

  it("gives Pi its own root back", () => {
    const { tui, root, held } = pi();
    const view = viewer();
    beside(tui, { component: view.column, panel: 64 });
    beside(tui, { component: view.column, panel: 50 });
    expect(beside(tui, undefined)).toBe(true);
    expect(held()).toBe(root);
    expect(standsBeside(tui)).toBe(false);
  });

  it("changes nothing where the screen is laid out another way", () => {
    const { tui, screen, held } = pi();
    const other = new VStack([{ component: lines("only", 3), basis: "auto" }]);
    screen.setLayoutRoot(other);
    expect(beside(tui, { component: viewer().column, panel: 64 })).toBe(false);
    expect(held()).toBe(other);
    const regular = { mode: "regular" } as unknown as TUI;
    expect(beside(regular, { component: viewer().column, panel: 64 })).toBe(
      false,
    );
  });

  it("no longer stands once Pi put its own root back", () => {
    const { tui, screen, root } = pi();
    beside(tui, { component: viewer().column, panel: 64 });
    screen.setLayoutRoot(root);
    expect(standsBeside(tui)).toBe(false);
  });
});

describe("the wheel", () => {
  const wheel = (screen: TuiAltScreen, x: number, delta: number) =>
    (
      screen as unknown as {
        dispatchMouseToLayout(event: object): unknown;
      }
    ).dispatchMouseToLayout({
      type: "wheel",
      button: "none",
      x,
      y: 5,
      screenX: x,
      screenY: 5,
      wheelDelta: delta,
      shift: false,
      alt: false,
      ctrl: false,
    });

  it("over the document scrolls that and never the chat, at its end too", () => {
    const { tui, screen, frame } = pi();
    const view = viewer();
    view.show(doc("plan", 30));
    beside(tui, { component: view.column, panel: 64 });
    const chat = () => frame().map((row) => row.slice(0, 8));
    const before = chat();
    // Pi draws nothing anew for it but the viewport that moved.
    expect(wheel(screen, 120, 2)).toMatchObject({ render: false });
    expect(frame()[2]).toContain("plan row 2");
    for (let i = 0; i < 40; i++) expect(wheel(screen, 120, 3)).toBeTruthy();
    expect(frame().join("\n")).toContain("plan row 30");
    for (let i = 0; i < 40; i++) expect(wheel(screen, 120, -3)).toBeTruthy();
    expect(frame()[2]).toContain("plan row 1");
    expect(chat()).toEqual(before);
  });
});

describe("the viewer", () => {
  it("starts another document at its top and keeps its place in the same one", () => {
    const { tui, frame } = pi();
    const view = viewer();
    view.show(doc("plan"));
    beside(tui, { component: view.column, panel: 64 });
    frame();
    view.scrollBy({ rows: 4 });
    expect(frame()[2]).toContain("plan row 3");
    view.show({ ...doc("plan"), status: "other" });
    expect(frame()[2]).toContain("plan row 3");
    view.show(doc("spec"));
    expect(frame()[2]).toContain("spec row 1");
  });

  it("lets no terminal sequence of a document through, and keeps its head to two rows", () => {
    const view = viewer();
    view.show({
      id: "plan",
      title: "A title\nover two rows\x1b]0;retitled\x07",
      text: "Text \x1b[2Jthat clears\x1b]52;c;AAAA\x07 the screen",
      status: "status\x1b[1m",
    });
    const rows = view.join(["", "", "", ""], 4, 60);
    const drawn = rows.join("\n");
    for (const sequence of ["\x1b[2J", "\x1b]", "\x07"])
      expect(drawn).not.toContain(sequence);
    expect(plain(rows)[0]).toContain("A title over two rows");
    expect(plain(rows)[1]).toContain("status · hint");
    expect(plain(rows)[2]).toContain("Text that clears the screen");
  });

  it("draws itself beside a screen that is no layout of Pi's, and scrolls there", () => {
    const view = viewer();
    view.show(doc("plan"));
    const left = Array.from({ length: 10 }, (_, i) => `room ${i}`);
    const joined = view.join(left, 20, 30);
    expect(joined).toHaveLength(10);
    for (const row of joined) expect(visibleWidth(row)).toBe(51);
    const rows = plain(joined);
    expect(rows[0]).toMatch(/^room 0 +│ Title of plan/);
    expect(rows[2]).toContain("plan row 1");
    view.scrollBy({ rows: 2 });
    expect(view.join(left, 20, 30)[2]).toContain("plan row 2");
    view.scrollBy({ rows: 1000 });
    expect(view.join(left, 20, 30).at(-1)).toContain("plan row 50");
    view.scrollBy({ rows: -1000 });
    expect(view.join(left, 20, 30)[2]).toContain("plan row 1");
  });
});
