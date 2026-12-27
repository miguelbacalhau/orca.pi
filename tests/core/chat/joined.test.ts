import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import {
  Box,
  type Component,
  Container,
  Spacer,
  stripTerminalSequences,
  type Terminal,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { joinRows } from "../../../src/core/chat/api.ts";
import wireModal from "../../../src/core/modal/index.ts";
import {
  ChatRow,
  NOTHING,
  registerNotices,
  setRowPad,
} from "../../../src/core/notice/api.ts";
import { type PiSession, startPi } from "../../session/fixture.ts";
import { realTheme } from "../theme/real.ts";

const SOURCE = { name: "Obj", color: "accent" } as const;
const rows = (lines: readonly string[]) =>
  lines.map((line) => stripTerminalSequences(line).trimEnd());
const click = (y: number, width = 60) => ({
  ...{ type: "click", button: "left", x: 12, y, width, height: 99 },
  ...{ screenX: 12, screenY: y },
});

/** Pi's screen as far as the chat on it goes. */
function screen(...children: Component[]) {
  const chat = new Container();
  for (const child of children) chat.addChild(child);
  const document = new Container();
  for (const part of [new Container(), new Container(), chat])
    document.addChild(part);
  return { chat, tui: { children: [document] } as unknown as TUI };
}

const theme = realTheme("dark");
/** A row as Pi has it for an entry: under an empty one, opened by `setExpanded` alone. */
class Entry extends Container {
  _expanded = false;
  constructor(
    private readonly text: string,
    readonly outputPad = 1,
  ) {
    super();
    this.rebuild();
  }
  setExpanded(expanded: boolean) {
    this._expanded = expanded;
    this.rebuild();
  }
  private rebuild() {
    this.clear();
    this.addChild(new Spacer(1));
    this.addChild(
      new ChatRow(theme, SOURCE, {
        row: { text: this.text },
        body: this._expanded ? [new Text(`all of ${this.text}`, 0, 0)] : [],
      }),
    );
  }
}

describe("the rows of Pi's chat", () => {
  it("touch where they follow one another, and stand apart from all else", () => {
    const { chat, tui } = screen(
      new Text("prose", 1, 0),
      new Entry("one"),
      new Entry("two"),
      // Pi's own empty row before what brings none, and what draws nothing.
      new Spacer(1),
      new ChatRow(theme, SOURCE, { row: { text: "three" } }, 1),
      NOTHING,
      new Entry("four"),
      new Spacer(1),
      new Text("a line of Pi's", 1, 0),
      new Entry("five"),
    );
    const before = rows(chat.render(60));
    expect(before.filter((row) => row === "")).toHaveLength(6);
    expect(joinRows(tui)).toBe(true);
    expect(rows(chat.render(60))).toEqual([
      // What is above, as Pi's header, is not the chat's.
      "",
      " prose",
      "",
      " Obj      one",
      " Obj      two",
      " Obj      three",
      " Obj      four",
      "",
      " a line of Pi's",
      "",
      " Obj      five",
    ]);
  });

  it("open alone at a click, on the row that is under it", () => {
    const { chat, tui } = screen(
      new Entry("one"),
      new Entry("two"),
      new Entry("three"),
    );
    joinRows(tui);
    expect(rows(chat.render(60))).toEqual([
      "",
      " Obj      one",
      " Obj      two",
      " Obj      three",
    ]);
    // The empty row before the first is no row.
    expect(chat.handleMouse(click(0) as never)).toBeUndefined();
    expect(chat.handleMouse(click(2) as never)).toMatchObject({
      handled: true,
    });
    const opened = [
      "",
      " Obj      one",
      "",
      " Obj      two",
      "          all of two",
      "",
      " Obj      three",
    ];
    expect(rows(chat.render(60))).toEqual(opened);
    expect(chat.handleMouse(click(3) as never)).toMatchObject({
      handled: true,
    });
    expect(rows(chat.render(60))).toHaveLength(4);
    // Another button, and what is no row of ours, are left alone.
    expect(
      chat.handleMouse({ ...click(2), button: "right" } as never),
    ).toBeUndefined();
    chat.addChild(new Text("prose", 1, 0));
    chat.render(60);
    expect(chat.handleMouse(click(4) as never)).toBeUndefined();
    expect(chat.handleMouse(click(40) as never)).toBeUndefined();
  });

  it("goes on to what answers the mouse itself, at its own place", () => {
    const heard: unknown[] = [];
    const answering = Object.assign(new Entry("two"), {
      handleMouse: (event: { y: number; height: number }) => {
        heard.push([event.y, event.height]);
        return { handled: true };
      },
    });
    const { chat, tui } = screen(new Entry("one"), answering);
    joinRows(tui);
    chat.render(60);
    // Told as if its empty row were there, since it knows of nothing else.
    expect(chat.handleMouse(click(2) as never)).toMatchObject({
      target: { component: answering, originY: 1, height: 2 },
    });
    expect(heard).toEqual([[1, 2]]);
  });

  it("are the same lines as long as nothing changed, and are asked no more than Pi asks", () => {
    let asked = 0;
    const counted = Object.assign(new Entry("two"), {});
    const render = counted.render.bind(counted);
    counted.render = (width) => {
      asked++;
      return render(width);
    };
    const { chat, tui } = screen(new Entry("one"), counted);
    joinRows(tui);
    const lines = chat.render(60);
    expect(chat.render(60)).toBe(lines);
    expect(asked).toBe(2);
    expect(chat.render(61)).not.toBe(lines);
  });

  it("are beside another extension's component whatever that is made of", () => {
    const others = {
      children: [null, { child: 1 }],
      render: () => ["third-party row"],
      invalidate() {},
    } as unknown as Component;
    const { chat, tui } = screen(new Entry("one"), others, new Entry("two"));
    joinRows(tui);
    const drawn = ["", " Obj      one", "third-party row", "", " Obj      two"];
    expect(rows(chat.render(60))).toEqual(drawn);
  });

  it("are Pi's own drawing for as long as ours fails", () => {
    const { chat, tui } = screen(new Entry("one"), new Entry("two"));
    joinRows(tui);
    let fails = true;
    const odd = new Entry("odd");
    Object.defineProperty(odd, "outputPad", {
      get: () => {
        if (fails) throw new Error("no");
        return 1;
      },
    });
    chat.addChild(odd);
    expect(rows(chat.render(60))).toHaveLength(6);
    expect(chat.handleMouse(click(1) as never)).toBeUndefined();
    fails = false;
    expect(rows(chat.render(60))).toHaveLength(4);
  });

  it("have the setting that Pi tells to an entry's component alone", () => {
    const { chat, tui } = screen(new Entry("one", 3));
    joinRows(tui);
    expect(rows(chat.render(60))).toEqual(["", "   Obj      one"]);
    setRowPad(1);
  });

  it("are Pi's own where its screen is laid out another way", () => {
    const { chat, tui } = screen(new Entry("one"), new Entry("two"));
    const own = Object.hasOwn(chat, "render");
    expect(own).toBe(false);
    const other = new Container();
    other.addChild(chat);
    for (const children of [undefined, [], [other], [{}], [new Text("x")]])
      expect(joinRows({ children } as unknown as TUI)).toBe(false);
    expect(Object.hasOwn(chat, "render")).toBe(false);
    expect(joinRows(tui)).toBe(true);
    // A box has columns of its own, and another's drawing is another's.
    const drawing = Object.assign(new Container(), {
      render: () => ["real transcript"],
    });
    const clicks = Object.assign(new Container(), {
      handleMouse: () => ({ handled: true }),
    });
    for (const last of [new Box(2, 1), drawing, clicks]) {
      const document = new Container();
      for (const part of [new Container(), new Container(), last])
        document.addChild(part);
      const { render } = last;
      expect(joinRows({ children: [document] } as unknown as TUI)).toBe(false);
      expect(last.render).toBe(render);
    }
    // Neither are clicks that another extension put there since.
    const later = screen(new Entry("one"));
    expect(joinRows(later.tui)).toBe(true);
    const handler = () => undefined;
    later.chat.handleMouse = handler;
    expect(joinRows(later.tui)).toBe(false);
    expect(later.chat.handleMouse).toBe(handler);
    // Each load of the extension puts its own there.
    const first = chat.render;
    joinRows(tui);
    expect(chat.render).not.toBe(first);
    expect(rows(chat.render(60))).toHaveLength(3);
  });
});

/** A terminal that only has a size. */
const terminal = (columns: number, lines: number) =>
  new Proxy({ columns, rows: lines, kittyProtocolActive: false } as object, {
    get: (known, key) =>
      key in known
        ? Reflect.get(known, key)
        : key === "drainInput"
          ? async () => {}
          : () => {},
  }) as Terminal;

describe("the installed Pi", () => {
  /** Pi's interactive mode with the extension in it, on a terminal nobody sees. */
  async function interactive(use: (pi: PiSession, chat: Container) => unknown) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "joined-"));
    const cwd = path.join(root, "project");
    fs.mkdirSync(cwd);
    const pi = await startPi({
      cwd,
      mode: "tui",
      wire: (api) => {
        registerNotices(api, "x:notice", SOURCE);
        wireModal(api);
      },
    });
    const mode = new InteractiveMode(pi.runtime, {
      terminal: terminal(80, 30),
      tuiMode: "fullscreen",
    } as ConstructorParameters<typeof InteractiveMode>[1]);
    try {
      await mode.init();
      await use(
        pi,
        (mode as unknown as { chatContainer: Container }).chatContainer,
      );
    } finally {
      mode.stop();
      await pi.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it("has its chat where the rows are joined, before and after a new session", () =>
    interactive(async (pi, chat) => {
      const drawn = () => rows(chat.render(80));
      const said = (...texts: string[]) => {
        for (const text of texts)
          pi.api.appendEntry("x:notice", { level: "info", text });
      };
      for (let session = 0; session < 2; session++) {
        said("one\nmore of one", "two");
        const all = drawn();
        const at = all.indexOf(" Obj      one");
        expect(all.slice(at - 1)).toEqual([
          "",
          " Obj      one",
          " Obj      two",
        ]);
        // A click opens the one, and no other.
        expect(chat.handleMouse(click(at, 80) as never)).toMatchObject({
          handled: true,
        });
        expect(drawn().slice(at)).toEqual([
          " Obj      one",
          "          more of one",
          "",
          " Obj      two",
        ]);
        await pi.runtime.newSession();
      }
    }));
});
