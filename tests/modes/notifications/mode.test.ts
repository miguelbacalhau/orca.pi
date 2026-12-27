import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ModeContext,
  modeByName,
  scrollKey,
} from "../../../src/core/modal/api.ts";
import type { Listed } from "../../../src/core/notifications/api.ts";
import notificationsModeExtension from "../../../src/modes/notifications/index.ts";
import {
  AGE_MS,
  createNotificationsMode,
  type NotificationsSource,
  renderList,
} from "../../../src/modes/notifications/mode.ts";

/** A theme that draws each color as a code of its own, so a test sees which a cell has. */
const COLORS = ["accent", "warning", "error", "success", "muted", "dim"];
const inked = (color: string, text: string) =>
  `\x1b[38;5;${COLORS.indexOf(color) + 1}m${text}\x1b[39m`;
const theme = {
  fg: inked,
  bg: (_: string, text: string) => text,
  bold: (text: string) => text,
  style: (text: string) => text,
  appearance: "dark",
} as unknown as Theme;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the colors are escapes.
const uncolored = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
/** A row's words: without its colors, the sides of its box and its rules. */
const plain = (line: string) =>
  uncolored(line).replace(/[│─]/g, "").replace(/\s+/g, " ").trim();

const NOW = 1_800_000_000_000;
const minutes = (ago: number) => NOW - ago * 60_000;

const item = (
  source: string,
  id: string,
  over: Partial<Listed> = {},
): Listed & { open: ReturnType<typeof vi.fn> } =>
  ({
    id,
    source,
    key: `${source}:${id}`,
    color: "accent",
    title: id,
    reason: `reason of ${id}`,
    urgency: "info",
    open: vi.fn(() => undefined),
    ...over,
  }) as Listed & { open: ReturnType<typeof vi.fn> };

const gear = () =>
  item("objective", "gear", {
    title: "Gear: dropped gear rolls 3 to 5 filled sockets (#285)",
    reason: "Build plan 1?",
    urgency: "needs",
    since: minutes(4),
    stays: "It waits for your answer: enter opens it",
  });
const cards = () =>
  item("objective", "cards", {
    title: "Cards: push, pull, jump and swap (#181)",
    reason: "its build ended · 5 of 5 phases",
    urgency: "finished",
    since: minutes(20),
    dismiss: vi.fn(),
  });
const agent = () =>
  item("agent", "web-research", {
    reason: "failed after 2m",
    urgency: "failed",
    since: minutes(31),
    dismiss: vi.fn(),
  });
const checks = () =>
  item("health", "checks", {
    // Health's rows are titled by whose the item is, not by what it is.
    title: "your project",
    reason: "The checks drifted from their sources",
    dismiss: vi.fn(),
  });

function open(start: Listed[] = [gear(), cards(), agent(), checks()]) {
  let items = start;
  const followers = new Set<() => void>();
  const source = {
    list: () => items,
    follow: vi.fn((listener: () => void) => {
      followers.add(listener);
      return () => followers.delete(listener);
    }),
    refresh: vi.fn(),
    now: () => NOW,
  } satisfies NotificationsSource;
  const def = createNotificationsMode(source);
  const mode: ModeContext = {
    ctx: { cwd: "/r/main", ui: {} } as unknown as ExtensionContext,
    switchTo: vi.fn(() => def.onExit?.(mode)),
    passthrough: vi.fn(),
    requestRender: vi.fn(),
    target: { deliver: vi.fn() },
    autocomplete: undefined,
  };
  def.onEnter?.(mode);
  // The first frame: it puts the cursor on the first row.
  def.renderScreen?.(120, 20, theme);
  return {
    def,
    mode,
    source,
    followers,
    send: (key: string) => def.handleInput(key, mode),
    render: (width = 120, height = 20) =>
      (def.renderScreen?.(width, height, theme) ?? []).map(plain),
    set: (next: Listed[]) => {
      items = next;
      for (const follower of followers) follower();
    },
  };
}
/** The row the cursor is on. */
const cursor = (lines: string[]) =>
  lines.find((line) => line.startsWith("›")) ?? "";

afterEach(() => vi.useRealTimers());

describe("the list of notifications", () => {
  const all = () => [gear(), cards(), agent(), checks()];

  it("says in its title how many there are and how many need you, and of each its urgency, its source, what it is about, why and since when", () => {
    const { lines, shown } = renderList(
      { items: all(), now: NOW },
      120,
      10,
      theme,
    );
    expect(lines).toHaveLength(10);
    for (const line of lines) expect(visibleWidth(line)).toBe(120);
    expect(lines.map(plain).filter(Boolean)).toEqual([
      "┌ Notifications · 4 · 1 needs you ┐",
      "› ! objective Gear: dropped gear rolls 3 to 5 filled sockets (#285) Build plan 1? 4m",
      "✓ objective Cards: push, pull, jump and swap (#181) its build ended · 5 of 5 phases 20m",
      "✕ agent web-research failed after 2m 31m",
      "· health your project The checks drifted from their sources",
      "└┘",
      // The cursor is on a question, which cannot be hidden: x is not offered.
      "enter open ? keys · esc close",
    ]);
    expect(shown).toBe("objective:gear");
    // What needs the user is said in its color, the title in sentence case.
    expect(lines[0]).toContain(inked("warning", "1 needs you"));
    expect(lines[0]).not.toContain("NOTIFICATIONS");
    // The urgency has its color beside its symbol, the source that of its mode.
    expect(lines[1]).toContain(inked("warning", "!"));
    expect(lines[2]).toContain(inked("success", "✓"));
    expect(lines[3]).toContain(inked("error", "✕"));
    expect(lines[4]).toContain(inked("muted", "·"));
    expect(lines[3]).toContain(inked("accent", "agent    "));
    // The age is at the right edge of the box, a column from its border.
    expect(uncolored(lines[1] ?? "")).toMatch(/ 4m │$/);
    expect(uncolored(lines[2] ?? "")).toMatch(/ 20m │$/);
  });

  it("draws one the user has seen dim all over, and counts it but not among those that need you", () => {
    const turn = item("objective", "seals", {
      title: "Seals",
      reason: "your turn: Shall I land it?",
      urgency: "needs",
      since: minutes(2),
      seen: true,
      dismiss: vi.fn(),
    });
    const { lines } = renderList(
      { items: [gear(), turn], now: NOW },
      120,
      10,
      theme,
    );
    expect(lines.map(plain).filter(Boolean).slice(0, 3)).toEqual([
      "┌ Notifications · 2 · 1 needs you ┐",
      "› ! objective Gear: dropped gear rolls 3 to 5 filled sockets (#285) Build plan 1? 4m",
      "! objective Seals your turn: Shall I land it? 2m",
    ]);
    expect(lines[2]).toContain(inked("dim", "!"));
    expect(lines[2]).toContain(inked("dim", "objective"));
    expect(lines[2]).not.toContain(inked("warning", "!"));
    expect(lines[2]).toContain(inked("dim", "your turn: Shall I land it?"));
    // Alone, nothing needs them: the title says only how many there are.
    expect(
      plain(renderList({ items: [turn], now: NOW }, 120, 10, theme).lines[0]),
    ).toBe("┌ Notifications · 1 ┐");
  });

  it("offers x only for a row that can be hidden, and nothing for an empty list", () => {
    const hint = (selected: string | undefined, items = all()) =>
      plain(
        renderList(
          { items, now: NOW, ...(selected ? { selected } : {}) },
          120,
          10,
          theme,
        ).lines.at(-1) ?? "",
      );
    expect(hint("objective:gear")).toBe("enter open ? keys · esc close");
    expect(hint("objective:cards")).toBe(
      "enter open · x hide ? keys · esc close",
    );
    expect(hint(undefined, [])).toBe("? keys · esc close");
    // A cursor whose row is gone has nothing to act on.
    expect(hint("objective:gone")).toBe("? keys · esc close");
  });

  it("gives the reason a row of its own under 100 columns, with the bar on both", () => {
    const bars: string[] = [];
    const barred = {
      ...theme,
      bg: (_: string, text: string) => {
        bars.push(plain(text));
        return text;
      },
    } as unknown as Theme;
    const { lines, room } = renderList(
      { items: all(), now: NOW, selected: "objective:cards" },
      80,
      23,
      barred,
    );
    expect(lines).toHaveLength(23);
    for (const line of lines) expect(visibleWidth(line)).toBe(80);
    expect(lines.map(plain).slice(0, 9)).toEqual([
      "┌ Notifications · 4 · 1 needs you ┐",
      "! objective Gear: dropped gear rolls 3 to 5 filled sockets (#285) 4m",
      "Build plan 1?",
      "› ✓ objective Cards: push, pull, jump and swap (#181) 20m",
      "its build ended · 5 of 5 phases",
      "✕ agent web-research 31m",
      "failed after 2m",
      "· health your project",
      "The checks drifted from their sources",
    ]);
    // The reason starts under the title.
    const at = (line: string | undefined, text: string) =>
      uncolored(line ?? "").indexOf(text);
    expect(at(lines[4], "its build")).toBe(at(lines[3], "Cards"));
    expect(bars).toEqual([
      "› ✓ objective Cards: push, pull, jump and swap (#181) 20m",
      "its build ended · 5 of 5 phases",
    ]);
    // A page is as many notifications as fit, not as many rows.
    expect(room).toBe(10);
  });

  it("cuts a title and a reason between two words, and says with … that it did", () => {
    const setup = item("health", "setup", {
      title: "Gear: dropped gear rolls 3 to 5 filled sockets and more of them",
      reason:
        "No setup script yet: new worktrees get only the files git tracks and nothing else at all",
    });
    const whole = new Set(`${setup.title} ${setup.reason}`.split(" "));
    for (const width of [40, 60, 80, 100, 110]) {
      const { lines } = renderList(
        { items: [setup], now: NOW },
        width,
        6,
        theme,
      );
      const rows = [lines[1], ...(width < 100 ? [lines[2]] : [])].map((line) =>
        plain(line ?? ""),
      );
      expect(rows.join(" ")).toContain("…");
      for (const word of rows.join(" ").split(/\s+/).slice(3))
        expect(whole, `${word} at ${width}`).toContain(
          word.endsWith("…")
            ? [...whole].find(
                (one) => one.replace(/[,;:.]+$/, "") === word.slice(0, -1),
              )
            : word,
        );
    }
    // A first word that fits its column whole stays whole.
    const wide = item("objective", "i18n", {
      title: "Internationalization support",
      reason: "Should I translate the menus?",
      since: NOW,
    });
    expect(
      plain(
        renderList({ items: [wide], now: NOW }, 44, 6, theme).lines[1] ?? "",
      ),
    ).toBe("› · objective Internationalization now");
    // Only a word wider than its room is cut inside.
    expect(
      plain(
        renderList(
          { items: [item("health", "x".repeat(90))], now: NOW },
          60,
          6,
          theme,
        ).lines[1] ?? "",
      ),
    ).toMatch(/ x+…$/);
  });

  it("says once that nothing waits, in its box, and offers no key for it", () => {
    const empty = renderList({ items: [], now: NOW }, 60, 6, theme);
    expect(empty.lines.map(plain).filter(Boolean)).toEqual([
      "┌ Notifications ┐",
      "Nothing waits for you.",
      "└┘",
      "? keys · esc close",
    ]);
    expect(empty.shown).toBeUndefined();
  });

  it("fits every size, and its last row always says escape", () => {
    for (const [width, height] of [
      [200, 40],
      [120, 30],
      [119, 30],
      [80, 24],
      [80, 18],
      [59, 8],
      [30, 5],
      [12, 4],
      [5, 3],
      [3, 2],
      [0, 0],
      [80, 1],
    ] as const) {
      const { lines, shown } = renderList(
        { items: [gear(), cards()], now: NOW, note: "It stays" },
        width,
        height,
        theme,
      );
      expect(lines).toHaveLength(height);
      for (const line of lines) expect(visibleWidth(line)).toBe(width);
      if (height > 0 && width >= 3)
        expect(plain(lines.at(-1) ?? "")).toMatch(/esc/);
      // A cursor is said to be drawn only where its row is, and on a box
      // wide enough for a title every drawn cursor is one a key acts on.
      const cursor = lines.some((line) => uncolored(line).includes("›"));
      if (shown !== undefined) expect(cursor).toBe(true);
      if (width >= 30) expect(shown !== undefined).toBe(cursor);
    }
    // A title that is an ellipsis alone names nothing: no key acts on its row.
    const narrow = renderList(
      { items: [gear(), cards()], now: NOW },
      24,
      12,
      theme,
    );
    expect(narrow.lines.map(plain).join("\n")).not.toMatch(/Ge|Ca/);
    expect(narrow.shown).toBeUndefined();
    // With two letters of it, it does.
    const wider = renderList(
      { items: [gear(), cards()], now: NOW },
      27,
      12,
      theme,
    );
    expect(wider.lines.map(plain)[1]).toMatch(/Ge…/);
    expect(wider.shown).toBe(gear().key);
    // Four rows have one for the list: the item is there on its first row alone, and can be opened.
    const short = renderList({ items: [gear()], now: NOW }, 80, 4, theme);
    expect(short.shown).toBe(gear().key);
    expect(short.lines.map(plain)[1]).toMatch(/^› ! objective Gear/);
    // There the reason is beside the title, as far as it fits: two of one
    // title, as health's of one owner are, are told apart before `x` hides one.
    const alike = [
      item("health", "checks", {
        title: "your project",
        reason: "The checks may be out of date",
      }),
      item("health", "setup", {
        title: "your project",
        reason: "The setup script may be out of date",
      }),
    ];
    const rowOf = (selected: string | undefined) => {
      const drew = renderList(
        { items: alike, now: NOW, ...(selected ? { selected } : {}) },
        80,
        4,
        theme,
      );
      return [drew.shown, plain(drew.lines[1] ?? "")];
    };
    expect(rowOf(undefined)).toEqual([
      alike[0]?.key,
      "› · health your project The checks may be out of date",
    ]);
    expect(rowOf(alike[1]?.key)).toEqual([
      alike[1]?.key,
      "› · health your project The setup script may be out of date",
    ]);
    // A long title of another row takes nothing from theirs.
    const beside = renderList(
      {
        items: [gear(), ...alike],
        now: NOW,
        selected: alike[1]?.key ?? "",
      },
      80,
      4,
      theme,
    );
    expect(beside.lines.map(plain)[1]).toBe(
      "› · health your project The setup script may be out of date",
    );
    // Where the row has no room for the reason either, no key acts on one of the two.
    const tight = renderList({ items: alike, now: NOW }, 30, 4, theme);
    expect(plain(tight.lines[1] ?? "")).toBe("› · health your project");
    expect(tight.shown).toBeUndefined();
    expect(plain(tight.lines.at(-1) ?? "")).not.toMatch(/hide|open/);
    // Nor where what fits of the two reasons is the same.
    const same = renderList({ items: alike, now: NOW }, 34, 4, theme);
    expect(plain(same.lines[1] ?? "")).toBe("› · health your project The…");
    expect(same.shown).toBeUndefined();
    // With two rows each, too, where the reasons' row is cut to the same.
    const low = renderList({ items: alike, now: NOW }, 20, 8, theme);
    expect(low.lines.map(plain).slice(1, 3)).toEqual([
      "› · health your",
      "The…",
    ]);
    expect(low.shown).toBeUndefined();
    // Two that say the same in full are no less known than they ever were.
    const scouts = [1, 9].map((ago) =>
      item("agent", `scout-${ago}`, {
        title: "scout",
        reason: "failed after 2s",
        urgency: "failed",
        since: minutes(ago),
      }),
    );
    for (const [width, height] of [
      [120, 24],
      [60, 4],
    ] as const)
      expect(
        renderList({ items: scouts, now: NOW }, width, height, theme).shown,
      ).toBe(scouts[0]?.key);
    // Nor are two whose ages on screen differ, whatever is cut of their reasons.
    const aged = [
      item("agent", "scout-a", {
        title: "scout",
        reason: "failed after 2s",
        since: minutes(1),
      }),
      item("agent", "scout-b", {
        title: "scout",
        reason: "failed after 3s",
        since: minutes(9),
      }),
    ];
    expect(renderList({ items: aged, now: NOW }, 29, 8, theme).shown).toBe(
      aged[0]?.key,
    );
    // One alone is what it is.
    expect(
      renderList({ items: alike.slice(0, 1), now: NOW }, 30, 4, theme).shown,
    ).toBe(alike[0]?.key);
    // Five have one for what is said of the last key, too.
    const said = renderList(
      { items: [gear()], now: NOW, note: "It stays" },
      80,
      5,
      theme,
    );
    expect(said.shown).toBe(gear().key);
    expect(said.lines.map(plain).slice(1, 3)).toEqual([
      expect.stringMatching(/^› ! objective Gear/),
      "It stays",
    ]);
    // Two rows have no room for a row of the list: no key is offered for one.
    const two = renderList({ items: [gear()], now: NOW }, 80, 2, theme);
    expect(plain(two.lines[1] ?? "")).toBe("? keys · esc close");
    expect(two.shown).toBeUndefined();
  });

  it("says what the last key came to on the last row of the box", () => {
    const { lines } = renderList(
      {
        items: all(),
        now: NOW,
        note: "It waits for your answer: enter opens it",
      },
      120,
      14,
      theme,
    );
    expect(plain(lines.at(-3) ?? "")).toBe(
      "It waits for your answer: enter opens it",
    );
    expect(lines.at(-3)).toContain(
      inked("warning", "It waits for your answer: enter opens it"),
    );
    expect(plain(lines.at(-2) ?? "")).toBe("└┘");
  });

  it("draws foreign text as one line of plain text", () => {
    const { lines } = renderList(
      {
        items: [
          item("health", "x", {
            title: "che\x1b[2Jcks\nand more",
            reason: "first\nsecond\x07",
          }),
        ],
        now: NOW,
        note: "why\nnot\x1b[0m",
      },
      100,
      8,
      theme,
    );
    expect(lines).toHaveLength(8);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: that none is left is the point.
    expect(uncolored(lines.join(""))).not.toMatch(/[\x00-\x1f]/);
    expect(plain(lines[1] ?? "")).toBe(
      "› · health checks and more first second",
    );
    expect(plain(lines.at(-3) ?? "")).toBe("why not");
  });

  it("scrolls to the cursor and says how many more there are", () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      item("agent", `a${i}`, { since: minutes(i) }),
    );
    const { lines, room, shown } = renderList(
      { items: many, selected: "agent:a20", now: NOW },
      100,
      10,
      theme,
    );
    expect(room).toBe(7);
    expect(shown).toBe("agent:a20");
    const text = lines.map(plain);
    expect(text.filter((line) => /… \d+ more/.test(line))).toHaveLength(2);
    expect(cursor(text)).toMatch(/^› · agent a20 /);
    // With a row for each of two it does the same, by notifications.
    const narrow = renderList(
      { items: many, selected: "agent:a20", now: NOW },
      80,
      12,
      theme,
    );
    expect(narrow.room).toBe(4);
    expect(narrow.shown).toBe("agent:a20");
    expect(cursor(narrow.lines.map(plain))).toMatch(/^› · agent a20 /);
  });
});

describe("the notifications mode", () => {
  it("opens the selected one as its source opens it, and says why where it cannot", () => {
    const first = gear();
    const second = agent();
    second.open.mockReturnValue("It is an agent of the hub");
    const f = open([first, second]);
    f.send("\r");
    expect(first.open).toHaveBeenCalledExactlyOnceWith(f.mode);
    f.send("j");
    f.render();
    f.send("\r");
    expect(second.open).toHaveBeenCalledExactlyOnceWith(f.mode);
    expect(f.render()).toContain("It is an agent of the hub");
    // The next key takes the line away.
    f.send("k");
    expect(f.render()).not.toContain("It is an agent of the hub");
  });

  it("dismisses through what the source has for it, and says why of one that stays", () => {
    const stays = gear();
    const goes = cards();
    const f = open([stays, goes]);
    f.send("x");
    expect(f.render()).toContain("It waits for your answer: enter opens it");
    f.send("j");
    expect(f.render()).not.toContain("It waits for your answer");
    // Nor does it stay beside another row that the wheel went to.
    f.send("k");
    f.render();
    f.send("x");
    expect(f.render()).toContain("It waits for your answer: enter opens it");
    f.def.scroller?.()?.({ rows: 1 });
    expect(f.render().join("\n")).not.toContain("It waits for your answer");
    f.send("x");
    expect(goes.dismiss).toHaveBeenCalledExactlyOnceWith(f.mode);
    // One that says neither still gets a line.
    const bare = open([item("health", "odd")]);
    bare.send("x");
    expect(bare.render()).toContain("It cannot be hidden");
    // No other key acts on anything.
    for (const key of ["d", "f", "a", "X", " "]) f.send(key);
    expect(goes.dismiss).toHaveBeenCalledTimes(1);
    expect(stays.open).not.toHaveBeenCalled();
  });

  it("dismisses only what the frame said: of one that says something else by now it says so, and opens it all the same", () => {
    const first = item("objective", "cards", {
      reason: "its build ended · Stopped",
      revision: "1",
      dismiss: vi.fn(),
    });
    const f = open([first]);
    // Another thing ended there before the next frame: the id is the same.
    const second = item("objective", "cards", {
      reason: "it was not started · No plan",
      revision: "1,2",
      dismiss: vi.fn(),
    });
    f.set([second]);
    f.send("x");
    expect(first.dismiss).not.toHaveBeenCalled();
    expect(second.dismiss).not.toHaveBeenCalled();
    // The frame that says why also shows what there is now: that is dismissed.
    expect(f.render().join("\n")).toMatch(
      /something else by now: x hides what you see/,
    );
    f.send("x");
    expect(second.dismiss).toHaveBeenCalledExactlyOnceWith(f.mode);
    // Opening goes by what it is of: there, all of it is shown.
    const g = open([first]);
    g.set([second]);
    g.send("\r");
    expect(second.open).toHaveBeenCalledExactlyOnceWith(g.mode);
  });

  it("has the list asked anew as it is entered and on r, and is labelled to fit the mode's box", () => {
    const f = open();
    expect(f.source.refresh).toHaveBeenCalledTimes(1);
    expect(f.def.label).toBe("notif");
    f.send("r");
    expect(f.source.refresh).toHaveBeenCalledTimes(2);
  });

  it("shows its keys on ?, where no key acts, and Escape is back at the list", () => {
    const one = cards();
    const f = open([one]);
    f.send("?");
    const text = f.render(120, 30);
    expect(text[0]).toBe("┌ Notifications · keys ┐");
    expect(text.join("\n")).toMatch(/enter open what it is about/);
    expect(text.join("\n")).toMatch(/x hide it, where it may be hidden/);
    expect(text.at(-1)).toBe("esc back");
    for (const key of ["x", "\r"]) f.send(key);
    expect(one.dismiss).not.toHaveBeenCalled();
    expect(one.open).not.toHaveBeenCalled();
    expect(f.def.onEscape?.(f.mode)).toBe(true);
    // Back, and before the list is drawn again: the last frame was the keys.
    f.def.handleInput("x", f.mode);
    f.def.handleInput("\r", f.mode);
    expect(one.dismiss).not.toHaveBeenCalled();
    expect(one.open).not.toHaveBeenCalled();
    expect(cursor(f.render())).toMatch(/^› ✓ objective Cards/);
    expect(f.def.onEscape?.(f.mode)).toBe(false);
  });

  it("stops at the ends of the list", () => {
    const f = open();
    f.send("k");
    expect(cursor(f.render())).toMatch(/^› ! objective Gear/);
    for (let press = 0; press < 9; press++) f.send("j");
    expect(cursor(f.render())).toMatch(/^› · health your project/);
  });

  it("keeps the cursor on its notification as the list changes, and never moves to another when that one is gone", () => {
    const f = open();
    f.send("j");
    expect(cursor(f.render())).toMatch(/^› ✓ objective Cards/);
    // Others come before it: it is still the one.
    f.set([item("agent", "new", { since: NOW }), gear(), cards(), checks()]);
    expect(f.mode.requestRender).toHaveBeenCalled();
    expect(cursor(f.render())).toMatch(/^› ✓ objective Cards/);
    // It is resolved: no row has the cursor, and no key acts.
    const left = [gear(), agent(), checks()];
    f.set(left);
    expect(cursor(f.render())).toBe("");
    f.send("\r");
    f.send("x");
    for (const one of left) {
      expect(one.open).not.toHaveBeenCalled();
      expect(one.dismiss ?? vi.fn()).not.toHaveBeenCalled();
    }
    expect(f.render().join("\n")).not.toContain("cannot be hidden");
    // The cursor comes back at the nearer end, by a key.
    f.send("j");
    expect(cursor(f.render())).toMatch(/^› ! objective Gear/);
  });

  it("acts on the row a frame drew the cursor on, never on one that came since", () => {
    const old = cards();
    const f = open([old]);
    const came = gear();
    f.set([came, old]);
    f.send("\r");
    expect(old.open).toHaveBeenCalledTimes(1);
    expect(came.open).not.toHaveBeenCalled();
    // The cursor moves onto a row that came, which no frame has shown.
    const g = open([old]);
    const next = agent();
    g.set([old, next]);
    g.send("j");
    g.send("x");
    expect(next.dismiss).not.toHaveBeenCalled();
    g.render();
    g.send("x");
    expect(next.dismiss).toHaveBeenCalledTimes(1);
    // And with no frame yet, no row was under any cursor.
    const one = gear();
    const unseen = createNotificationsMode({
      list: () => [one],
      follow: () => () => {},
    });
    unseen.onEnter?.(f.mode);
    for (const key of ["\r", "x", "j"]) unseen.handleInput(key, f.mode);
    expect(one.open).not.toHaveBeenCalled();
    unseen.reset();
  });

  it("scrolls by the cursor, with the keys every screen has", () => {
    const f = open();
    f.def.screens.current.scroll?.(scrollKey("G") as never);
    expect(cursor(f.render())).toMatch(/^› · health your project/);
    f.def.screens.current.scroll?.({ rows: -1 });
    expect(cursor(f.render())).toMatch(/^› ✕ agent/);
    f.send("\x1b[H");
    expect(cursor(f.render())).toMatch(/^› ! objective Gear/);
  });

  it("follows the list only while it is open, and has the ages go on by a slow clock", () => {
    vi.useFakeTimers();
    const f = open();
    expect(f.followers.size).toBe(1);
    vi.mocked(f.mode.requestRender).mockClear();
    vi.advanceTimersByTime(AGE_MS);
    expect(f.mode.requestRender).toHaveBeenCalledTimes(1);
    f.def.onExit?.(f.mode);
    expect(f.followers.size).toBe(0);
    vi.advanceTimersByTime(AGE_MS * 3);
    expect(f.mode.requestRender).toHaveBeenCalledTimes(1);
    // A visit begins at the top again.
    f.def.onEnter?.(f.mode);
    expect(cursor(f.render())).toMatch(/^› ! objective Gear/);
    f.def.onExit?.(f.mode);
  });
});

describe("notifications mode wiring", () => {
  beforeEach(() => {
    const holder = globalThis as Record<symbol, unknown>;
    delete holder[Symbol.for("orca.pi/modal-registry")];
  });

  it("registers n in a terminal only, for rooms too, and keeps its identity over a reload", () => {
    const on = vi.fn();
    const registerCommand = vi.fn();
    notificationsModeExtension({
      on,
      registerCommand,
      sendUserMessage() {},
    } as unknown as ExtensionAPI);
    // The command of the view, in every session.
    expect(registerCommand.mock.calls.map(([name]) => name)).toEqual([
      "notifications",
    ]);
    const start = on.mock.calls[0]?.[1] as (
      event: SessionStartEvent,
      ctx: ExtensionContext,
    ) => void;
    start({ type: "session_start", reason: "startup" }, {
      mode: "rpc",
    } as ExtensionContext);
    expect(modeByName("notifications")).toBeUndefined();
    start({ type: "session_start", reason: "startup" }, {
      mode: "tui",
    } as ExtensionContext);
    const mode = modeByName("notifications");
    expect(mode).toMatchObject({ entryKey: "n", inRoom: true });
    start({ type: "session_start", reason: "reload" }, {
      mode: "tui",
    } as ExtensionContext);
    expect(modeByName("notifications")).toBe(mode);
    // With no source it still draws.
    expect(mode?.renderScreen?.(40, 4, theme)).toHaveLength(4);
  });
});
