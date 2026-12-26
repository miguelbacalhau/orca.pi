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
const plain = (line: string) => uncolored(line).replace(/\s+/g, " ").trim();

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
  lines.find((line) => line.startsWith("▸")) ?? "";

afterEach(() => vi.useRealTimers());

describe("the list of notifications", () => {
  it("says how many there are, and of each its urgency as a symbol, its source, what it is about, why and since when", () => {
    const { lines } = renderList(
      { items: [gear(), cards(), agent(), checks()], now: NOW },
      120,
      10,
      theme,
    );
    expect(lines).toHaveLength(10);
    for (const line of lines) expect(visibleWidth(line)).toBe(120);
    expect(lines.map(plain).filter(Boolean)).toEqual([
      "NOTIFICATIONS 4",
      "▸ ! objective Gear: dropped gear rolls 3 to 5 filled sockets (#285) Build plan 1? 4m",
      "✓ objective Cards: push, pull, jump and swap (#181) its build ended · 5 of 5 phases 20m",
      "✕ agent web-research failed after 2m 31m",
      "· health checks The checks drifted from their sources",
      "enter open · x hide · j/k ctrl+u/d pgup/dn g/G scroll · esc back",
    ]);
    // The urgency has its color beside its symbol, the source that of its mode.
    expect(lines[1]).toContain(inked("warning", "!"));
    expect(lines[2]).toContain(inked("success", "✓"));
    expect(lines[3]).toContain(inked("error", "✕"));
    expect(lines[4]).toContain(inked("muted", "·"));
    expect(lines[3]).toContain(inked("accent", "agent    "));
  });

  it("cuts a title and a reason between two words, and says with … that it did", () => {
    const setup = item("health", "setup", {
      title: "Gear: dropped gear rolls 3 to 5 filled sockets",
      reason:
        "No setup script yet: new worktrees get only the files git tracks",
    });
    const whole = new Set(`${setup.title} ${setup.reason}`.split(" "));
    for (const width of [60, 70, 80, 90]) {
      const row = plain(
        renderList({ items: [setup], now: NOW }, width, 6, theme).lines[1] ??
          "",
      );
      expect(row).toContain("…");
      for (const word of row.split(/\s+/).slice(3))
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
        renderList({ items: [wide], now: NOW }, 63, 6, theme).lines[1] ?? "",
      ),
    ).toBe("▸ · objective Internationalization Should I translate… now");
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
    ).toMatch(/ x+… /);
  });

  it("says that nothing waits, fits any size, and keeps the title on a narrow one", () => {
    const empty = renderList({ items: [], now: NOW }, 60, 6, theme);
    expect(empty.lines.map(plain).filter(Boolean)).toEqual([
      "NOTIFICATIONS",
      "Nothing waits for you.",
      // The keys that do not fit go whole, the least needed first.
      "enter open · x hide · j/k ctrl+u/d pgup/dn g/G scroll",
    ]);
    expect(empty.shown).toBeUndefined();
    for (const [width, height] of [
      [200, 40],
      [59, 8],
      [30, 5],
      [12, 4],
      [5, 3],
      [0, 0],
      [80, 1],
    ]) {
      const { lines } = renderList(
        { items: [gear(), cards()], now: NOW, note: "It stays" },
        width,
        height,
        theme,
      );
      expect(lines).toHaveLength(height);
      for (const line of lines) expect(visibleWidth(line)).toBe(width);
    }
    const narrow = renderList({ items: [gear()], now: NOW }, 50, 6, theme);
    expect(plain(narrow.lines[1] ?? "")).toMatch(
      /^▸ ! objective Gear: dropped gear rolls 3.* 4m$/,
    );
    expect(narrow.lines[1]).not.toContain("Build plan");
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
      "▸ · health checks and more first second",
    );
    expect(plain(lines[3] ?? "")).toBe("why not");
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
    expect(cursor(text)).toMatch(/^▸ · agent a20 /);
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

  it("has the list asked anew as it is entered, and is labelled to fit the mode's box", () => {
    const f = open();
    expect(f.source.refresh).toHaveBeenCalledTimes(1);
    expect(f.def.label).toBe("notif");
  });

  it("keeps the cursor on its notification as the list changes, and never moves to another when that one is gone", () => {
    const f = open();
    f.send("j");
    expect(cursor(f.render())).toMatch(/^▸ ✓ objective Cards/);
    // Others come before it: it is still the one.
    f.set([item("agent", "new", { since: NOW }), gear(), cards(), checks()]);
    expect(f.mode.requestRender).toHaveBeenCalled();
    expect(cursor(f.render())).toMatch(/^▸ ✓ objective Cards/);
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
    expect(cursor(f.render())).toMatch(/^▸ ! objective Gear/);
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
    expect(cursor(f.render())).toMatch(/^▸ · health checks/);
    f.def.screens.current.scroll?.({ rows: -1 });
    expect(cursor(f.render())).toMatch(/^▸ ✕ agent/);
    f.send("g");
    expect(cursor(f.render())).toMatch(/^▸ ! objective Gear/);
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
    expect(cursor(f.render())).toMatch(/^▸ ! objective Gear/);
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
