import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ModeContext, modeByName } from "../../../src/core/modal/api.ts";
import { selectIn } from "../../../src/core/notifications/api.ts";
import healthModeExtension from "../../../src/modes/health/index.ts";
import {
  actHint,
  createHealthMode,
  type HealthSource,
  renderDetails,
  renderList,
} from "../../../src/modes/health/mode.ts";
import type { Board, HealthItem } from "../../../src/workflows/orca/api.ts";

const theme = {
  fg: (_: string, text: string) => text,
  bg: (_: string, text: string) => `>${text}`,
  bold: (text: string) => text,
  style: (text: string) => text,
  appearance: "dark",
} as unknown as Theme;

/** The list's rows alone. */
const listLines = (...args: Parameters<typeof renderList>) =>
  renderList(...args).lines;

const at = "2026-12-25T10:00:00.000Z";
const checks: HealthItem = {
  id: "checks",
  kind: "live",
  state: "blocking",
  open: true,
  subject: "checks",
  title: "No checks yet: a build cannot start",
  about: "project",
  dir: "/h",
  live: {
    id: "checks",
    level: "blocking",
    title: "No checks yet: a build cannot start",
    cause: ".orca/checks.json is absent.",
    state: "absent",
    fix: "setup",
    evidence: ["/r/.orca/checks.json"],
  },
};
const lock: HealthItem = {
  id: "lock:20261225-100000-old:executor",
  subject: "locks",
  kind: "live",
  state: "warning",
  open: true,
  title: "An older Orca left a lock on 20261225-100000-old",
  about: "project",
  dir: "/h",
  live: {
    id: "lock:20261225-100000-old:executor",
    level: "warning",
    title: "An older Orca left a lock on 20261225-100000-old",
    cause: "The lock has no owner record.",
    state: "legacy",
    fix: "manual",
    advice: "Remove the directory once no older Orca runs.",
    evidence: [],
  },
};
const entry = (
  id: string,
  over: Partial<HealthItem> = {},
  about: HealthItem["about"] = "project",
): HealthItem => ({
  id,
  kind: "entry",
  state: "open",
  open: true,
  title: "The lint check reads a stale cache",
  subject: about,
  about,
  dir: "/h",
  seen: 3,
  entry: {
    version: 3,
    id,
    at,
    updated: at,
    about,
    title: "The lint check reads a stale cache",
    cause: "The lint check reads a stale cache\x1b]0;owned\x07 every time",
    improvement: "Clear the cache before the check runs",
    size: "small",
    evidence: ["checks.json: lint", "journal.jsonl 10:02"],
    orca: "0.3.0 abc1234",
    repository: "/r",
    seen: [
      {
        signal: "S-1",
        at,
        what: "lint failed twice",
        where: "P2",
        guess: "the cache",
        guessHeld: "partly",
      },
    ],
  },
  ...over,
});
const signal: HealthItem = {
  id: "S-9",
  subject: "signal",
  kind: "signal",
  state: "validating",
  open: false,
  title: "odd output",
  about: "project",
  dir: "/h",
  signal: {
    version: 3,
    id: "S-9",
    at,
    from: { kind: "session" },
    what: "odd output",
    guess: "a flaky test",
    count: 2,
    last: at,
  },
};

const board = (items: HealthItem[], over: Partial<Board> = {}): Board => ({
  listing: {
    items,
    open: items.filter((item) => item.open).length,
    blocking: items.filter((item) => item.state === "blocking").length,
    unread: [],
  },
  seen: new Date(at),
  ...over,
});
const all = [
  checks,
  lock,
  entry("H-1"),
  entry("H-2", {}, "orca"),
  signal,
  entry("H-3", {
    state: "done",
    open: false,
    decided: { state: "done", at, note: "objective 20261225-fix" },
  }),
];

function open(items: HealthItem[] = all) {
  let shown: Board | undefined = board(items);
  const followers = new Set<() => void>();
  const source = {
    board: () => shown,
    version: () => "Orca: abc1234 of 2026-12-24 (/opt/orca)",
    follow: vi.fn((listener: () => void) => {
      followers.add(listener);
      return () => followers.delete(listener);
    }),
    refresh: vi.fn(async () => {}),
    act: vi.fn(),
  } satisfies HealthSource;
  const def = createHealthMode(source);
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
  def.renderScreen?.(100, 30, theme);
  return {
    def,
    mode,
    source,
    followers,
    send: (key: string) => def.handleInput(key, mode),
    render: (width = 100, height = 30) =>
      def.renderScreen?.(width, height, theme) ?? [],
    set: (items: HealthItem[] | undefined) => {
      shown = items && board(items);
      for (const follower of followers) follower();
    },
    acted: () => source.act.mock.calls.map(([line]) => line),
  };
}
/** The row the cursor is on. */
const cursor = (lines: string[]) =>
  lines.find((line) => line.includes(">"))?.replace(/\s+/g, " ") ?? "";

describe("the health list", () => {
  it("says which Orca runs, what is open, and a row per item with the worst first", () => {
    const lines = listLines(
      { board: board(all), version: "Orca: abc1234 (/opt/orca)" },
      100,
      20,
      theme,
    );
    expect(lines).toHaveLength(20);
    expect(lines[0]).toContain("Orca: abc1234 (/opt/orca)");
    expect(lines[1]).toContain("4 open · 1 stops a build");
    const rows = lines.slice(3, 9).map((line) => line.replace(/\s+/g, " "));
    expect(rows[0]).toContain("! stops a build repository No checks yet");
    expect(rows[1]).toContain("● warning repository An older Orca left a lock");
    expect(rows[2]).toContain("● open project The lint check");
    expect(rows[3]).toContain("● open Orca The lint check");
    expect(rows[4]).toContain("· being checked unconfirmed odd output");
    expect(rows[5]).toContain("· done project The lint check");
    // The hints name what the selected item can do, and nothing else.
    expect(lines.at(-1)).toContain(
      "enter details · f remake setup and checks · x hide · s set up anew · r read again",
    );
    expect(actHint(entry("H-1"))).toBe(
      "f new objective (marks this done) · d mark done · x hide",
    );
    expect(actHint(all[5])).toBe("u open again");
    expect(actHint(signal)).toBe("being checked: nothing to do yet");
    expect(actHint(undefined)).toBe("");
    // It says which row the cursor was drawn on, and none where no row fits.
    const drawn = (height: number, selected?: string) =>
      renderList(
        { board: board(all), version: "v", selected },
        100,
        height,
        theme,
      ).shown;
    expect([drawn(20, "H-1"), drawn(20, "gone"), drawn(4, "H-1")]).toEqual([
      "H-1",
      undefined,
      undefined,
    ]);
    // Nor where a row has no column for what names the item.
    const narrow = (width: number) =>
      renderList(
        { board: board(all), version: "v", selected: "H-1" },
        width,
        20,
        theme,
      ).shown;
    expect([narrow(3), narrow(4)]).toEqual([undefined, "H-1"]);
  });

  it("fits every width and height it is given, and keeps the cursor in view", () => {
    const many = Array.from({ length: 40 }, (_, index) => entry(`H-${index}`));
    for (const [width, height] of [
      [200, 50],
      [80, 24],
      [40, 12],
      [20, 6],
      [8, 3],
      [1, 1],
      [0, 0],
    ]) {
      const lines = listLines(
        { board: board(many), version: "Orca: abc", selected: "H-30" },
        width,
        height,
        theme,
      );
      expect(lines).toHaveLength(height);
      for (const line of lines)
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      const details = renderDetails(many[0], 0, width, height, theme);
      expect(details.lines).toHaveLength(height);
      for (const line of details.lines)
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
    const lines = listLines(
      { board: board(many), version: "Orca: abc", selected: "H-30" },
      80,
      12,
      theme,
    );
    expect(lines.filter((line) => line.includes(">"))).toHaveLength(1);
    expect(lines.join("\n")).toMatch(/… \d+ more/);
  });

  it("says what it could not read, and that nothing is open", () => {
    const lines = listLines(
      {
        board: {
          ...board([]),
          failed: "git is gone",
          listing: {
            items: [],
            open: 0,
            blocking: 0,
            unread: [{ dir: "/h", version: 3, broken: 0 }],
          },
        },
        version: undefined,
      },
      120,
      12,
      theme,
    ).join("\n");
    expect(lines).toContain("Orca: version unknown");
    expect(lines).toContain("Nothing is open.");
    expect(lines).toContain("Not all of it could be read: git is gone");
    expect(lines).toContain(
      "3 saved reports in /h were written by another version of Orca.",
    );
    expect(
      listLines({ board: undefined, version: "v" }, 60, 5, theme).join("\n"),
    ).toContain("being read");
  });
});

describe("an item's details", () => {
  it("shows an entry whole: cause, where, suggestion, evidence, the fix, sightings with the guess as a guess, and the version", () => {
    const { lines } = renderDetails(entry("H-1"), 0, 100, 60, theme);
    const text = lines.map((line) => line.trimEnd()).join("\n");
    expect(lines[0]).toContain("H-1 · project · open");
    expect(text).toContain("The lint check reads a stale cache every time");
    // What a record holds can retitle no window.
    expect(text).not.toContain("\x1b]0;");
    expect(text).toContain("Where to fix\n this repository");
    expect(text).toContain("Suggested improvement (small)");
    expect(text).toContain("· checks.json: lint");
    expect(text).toContain("The fix (f)\n Proposes: ");
    expect(text).toMatch(/You approve: .+\n Applies: /);
    expect(text).toContain("Seen 3 times");
    expect(text).toContain("lint failed twice (P2)");
    expect(text).toContain(
      "The noticer's guess, no more than that: the cache · it held: partly",
    );
    expect(text).toContain("Orca 0.3.0 abc1234 · in /r");
    expect(lines.at(-1)).toContain(
      "f new objective (marks this done) · d mark done · x hide · esc back",
    );
  });

  it("shows a live issue, a decision and a signal for what they are", () => {
    const live = renderDetails(lock, 0, 100, 40, theme).lines.join("\n");
    expect(live).toContain("The lock has no owner record.");
    expect(live).toContain("Remove the directory once no older Orca runs.");
    expect(live).toContain("takes it off the list once it is fixed");
    expect(live).toContain("f show what to do · x hide · esc back · j/k");
    const done = renderDetails(all[5], 0, 100, 60, theme).lines.join("\n");
    expect(done).toContain("done on 2026-12-25 10:00 · objective 20261225-fix");
    const noted = renderDetails(signal, 0, 100, 40, theme).lines.join("\n");
    expect(noted).toContain("The noticer's guess, no more than that");
    expect(noted).toContain("2 times");
    expect(noted).toContain("nothing to fix or to mark");
    expect(noted).not.toContain("The fix (f)");
    expect(renderDetails(undefined, 0, 60, 5, theme).lines[0]).toContain(
      "no longer in the list",
    );
  });

  it("scrolls no further than its end", () => {
    const first = renderDetails(entry("H-1"), 0, 60, 8, theme);
    expect(first).toMatchObject({ room: 6, offset: 0 });
    const end = renderDetails(entry("H-1"), 9999, 100, 8, theme);
    expect(end.offset).toBeGreaterThan(0);
    expect(end.lines.join("\n")).toContain("Orca 0.3.0 abc1234");
    expect(end.lines).toHaveLength(8);
  });
});

describe("the health mode", () => {
  it("is entered with h, heeds a room, and has the list read as it opens and never by itself", () => {
    const f = open();
    expect(f.def).toMatchObject({
      name: "health",
      entryKey: "h",
      inRoom: true,
    });
    expect(f.source.refresh).toHaveBeenCalledOnce();
    expect(f.source.follow).toHaveBeenCalledOnce();
    expect(f.render()[0]).toContain("Orca: abc1234 of 2026-12-24");
    // The session read again: a frame, and no read of the mode's own.
    f.set([checks]);
    expect(f.mode.requestRender).toHaveBeenCalled();
    expect(f.source.refresh).toHaveBeenCalledOnce();
    f.send("r");
    expect(f.source.refresh).toHaveBeenCalledTimes(2);
    f.def.onExit?.(f.mode);
    expect(f.followers.size).toBe(0);
  });

  it("moves the cursor over the rows, and stops at the ends", () => {
    const f = open();
    expect(cursor(f.render())).toContain("No checks yet");
    f.send("k");
    expect(cursor(f.render())).toContain("No checks yet");
    f.send("j");
    f.send("j");
    expect(cursor(f.render())).toContain("open project");
    f.send("G");
    expect(cursor(f.render())).toContain("done project");
    f.send("j");
    expect(cursor(f.render())).toContain("done project");
    f.send("g");
    expect(cursor(f.render())).toContain("No checks yet");
    // The wheel and Pi's page keys move it too: the chat beneath never scrolls.
    const scroll = f.def.scroller?.();
    scroll?.({ rows: 2 });
    expect(cursor(f.render())).toContain("open project");
    scroll?.({ pages: 1 });
    expect(cursor(f.render())).toContain("done project");
    scroll?.("start");
    expect(cursor(f.render())).toContain("No checks yet");
  });

  it("decides nothing: each key that acts gives the doctor's line with the id to the conversation", () => {
    const f = open();
    f.send("x");
    f.send("j");
    f.send("j");
    // No frame has shown the cursor there yet: nothing to act on.
    f.send("d");
    expect(f.acted()).toEqual(["/health dismiss checks"]);
    f.render();
    f.send("d");
    f.send("x");
    f.send("u");
    expect(f.mode.switchTo).not.toHaveBeenCalled();
    f.send("f");
    expect(f.acted()).toEqual([
      "/health dismiss checks",
      "/health done H-1",
      "/health dismiss H-1",
      "/health reopen H-1",
      "/health fix H-1",
    ]);
    // A fix talks in the chat: the screen makes way for it.
    expect(f.mode.switchTo).toHaveBeenCalledWith("normal");
    expect(f.source.act.mock.calls[0][1]).toBe(f.mode);
  });

  it("acts on nothing for a signal, nor for a selection that is gone", () => {
    const f = open();
    for (let i = 0; i < 4; i++) f.send("j");
    expect(cursor(f.render())).toContain("being checked unconfirmed");
    for (const key of ["f", "d", "x", "u"]) f.send(key);
    f.send("k");
    expect(cursor(f.render())).toContain("open Orca");
    // A screen with no room for a row shows no cursor: no key acts.
    f.render(100, 4);
    for (const key of ["f", "d", "\r"]) f.send(key);
    expect(f.acted()).toEqual([]);
    f.render();
    // The row under the cursor goes: no other takes its place by itself.
    f.set([checks, lock]);
    for (const key of ["f", "d", "x", "u"]) f.send(key);
    f.send("\r");
    expect(f.acted()).toEqual([]);
    expect(f.def.screens.depth).toBe(1);
    f.send("j");
    f.render();
    f.send("d");
    expect(f.acted()).toEqual(["/health done checks"]);
  });

  it("opens the selected item with enter, scrolls it, acts from there, and esc goes back", () => {
    const f = open();
    f.send("j");
    f.send("j");
    f.render();
    f.send("\r");
    expect(f.def.screens.depth).toBe(2);
    expect(f.render(80, 10)[0]).toContain("H-1 · project · open");
    expect(f.def.scroller?.()).toBeTypeOf("function");
    f.send("j");
    f.send("j");
    expect(f.render(80, 10).join("\n")).not.toContain(" Cause");
    f.def.scroller?.()?.("start");
    expect(f.render(80, 10).join("\n")).toContain(" Cause");
    f.def.scroller?.()?.("end");
    expect(f.render(80, 10).join("\n")).toContain("Orca 0.3.0 abc1234");
    f.send("d");
    expect(f.acted()).toEqual(["/health done H-1"]);
    // It went from the list meanwhile: said, and no key acts on another.
    f.set([checks]);
    expect(f.render(80, 10)[0]).toContain("no longer in the list");
    f.send("x");
    expect(f.acted()).toHaveLength(1);
    expect(f.def.onEscape?.(f.mode)).toBe(true);
    expect(f.def.screens.depth).toBe(1);
    expect(f.def.onEscape?.(f.mode)).toBe(false);
  });

  it("draws while nothing was read yet", () => {
    const f = open();
    f.set(undefined);
    expect(f.render(60, 6).join("\n")).toContain("being read");
    for (const key of ["j", "k", "g", "G", "\r", "f", "d"]) f.send(key);
    expect(f.acted()).toEqual([]);
  });

  it("starts on the item a notification was opened with, once", () => {
    selectIn("health", "H-2");
    const f = open();
    expect(cursor(f.render())).toContain("stale cache");
    f.send("d");
    expect(f.acted()).toEqual(["/health done H-2"]);
    // The next visit begins at the top again.
    expect(cursor(open().render())).toContain("No checks yet");
    // One that is gone by then is not replaced by another.
    selectIn("health", "H-gone");
    const g = open();
    expect(cursor(g.render())).toBe("");
    g.send("d");
    expect(g.acted()).toEqual([]);
  });

  it("works the setup out anew with s, whatever is listed, and makes way for the chat", () => {
    // Nothing is wrong, and nothing is selected.
    const f = open([]);
    f.send("s");
    expect(f.acted()).toEqual(["/health setup"]);
    expect(f.mode.switchTo).toHaveBeenCalledExactlyOnceWith("normal");
    // On an item, and with it open: the same line, never the item's fix.
    const g = open([entry("H-1")]);
    g.send("s");
    g.send("\r");
    g.render();
    g.send("s");
    expect(g.acted()).toEqual(["/health setup", "/health setup"]);
    // Before anything was read too.
    const h = open();
    h.set(undefined);
    h.send("s");
    expect(h.acted()).toEqual(["/health setup"]);
  });

  it("acts on the row a frame drew the cursor on, never on one that came since", () => {
    const f = open([entry("H-1")]);
    // Read again before the next frame: another row is first now.
    f.set([checks, entry("H-1")]);
    f.send("f");
    expect(f.acted()).toEqual(["/health fix H-1"]);
    // The cursor moves onto the row that came, which no frame has shown.
    const g = open([entry("H-1")]);
    g.set([entry("H-1"), checks]);
    g.send("j");
    g.send("f");
    expect(g.acted()).toEqual([]);
    g.render();
    g.send("f");
    expect(g.acted()).toEqual(["/health fix checks"]);
    // And with no frame yet, no row was under any cursor.
    const source = {
      board: () => board([checks]),
      version: () => undefined,
      follow: () => () => {},
      refresh: async () => {},
      act: vi.fn(),
    };
    const unseen = createHealthMode(source);
    unseen.onEnter?.(f.mode);
    for (const key of ["f", "d", "x", "u", "j", "\r"])
      unseen.handleInput(key, f.mode);
    expect(source.act).not.toHaveBeenCalled();
    expect(unseen.screens.depth).toBe(1);
  });
});

describe("health mode wiring", () => {
  beforeEach(() => {
    const holder = globalThis as Record<symbol, unknown>;
    delete holder[Symbol.for("orca.pi/modal-registry")];
  });

  it("registers h in a terminal only, and keeps its identity over a reload", () => {
    const on = vi.fn();
    healthModeExtension({ on } as unknown as ExtensionAPI);
    const start = on.mock.calls[0]?.[1] as (
      event: SessionStartEvent,
      ctx: ExtensionContext,
    ) => void;
    start({ type: "session_start", reason: "startup" }, {
      mode: "rpc",
    } as ExtensionContext);
    expect(modeByName("health")).toBeUndefined();
    start({ type: "session_start", reason: "startup" }, {
      mode: "tui",
    } as ExtensionContext);
    const mode = modeByName("health");
    expect(mode?.entryKey).toBe("h");
    start({ type: "session_start", reason: "reload" }, {
      mode: "tui",
    } as ExtensionContext);
    expect(modeByName("health")).toBe(mode);
    // With no session's list it still draws.
    expect(mode?.renderScreen?.(40, 4, theme)).toHaveLength(4);
  });
});
