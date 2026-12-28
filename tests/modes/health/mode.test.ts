import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  enterRoom,
  keyHints,
  leaveRoom,
  type ModeContext,
  modeByName,
  type Room,
} from "../../../src/core/modal/api.ts";
import { selectIn } from "../../../src/core/notifications/api.ts";
import healthModeExtension from "../../../src/modes/health/index.ts";
import {
  createHealthMode,
  type HealthSource,
  itemKeys,
  renderDetails,
  renderList,
} from "../../../src/modes/health/mode.ts";
import {
  type Board,
  type HealthItem,
  WHOSE,
} from "../../../src/workflows/orca/api.ts";

const theme = {
  fg: (_: string, text: string) => text,
  bg: (_: string, text: string) => `>${text}`,
  bold: (text: string) => text,
  style: (text: string) => text,
  appearance: "dark",
} as unknown as Theme;

/** A row's words: without the sides of its box and its rules. */
const plain = (line: string) =>
  bare(line).replace(/[│─>]/g, "").replace(/\s+/g, " ").trim();
/** A row without the styles the layout ends its bar with. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the styles are escapes.
const bare = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
/** The words of a row's columns from `from` up to `to`, the bar's mark aside. */
const part = (line: string | undefined, from: number, to?: number) =>
  plain(
    bare(line ?? "")
      .replace(">", "")
      .slice(from, to),
  );
/** What the hint row offers for an item. */
const offered = (item: HealthItem | undefined, list = true) =>
  keyHints(itemKeys(item, undefined, list)).join(" · ");

/** The list's rows alone. */
const listLines = (...args: Parameters<typeof renderList>) =>
  renderList(...args).lines;

const at = "2026-12-25T10:00:00.000Z";
const checks: HealthItem = {
  id: "checks",
  kind: "live",
  state: "blocking",
  open: true,
  whose: "your project",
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
  whose: "your project",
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
  whose: WHOSE[about],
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
  entry("H-2", { title: "Orca waits a minute for nothing" }, "orca"),
  signal,
  entry("H-3", {
    title: "The test suite leaves a server on port 4100",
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

/** A blocker the user hid: it is open no more, and stops a build all the same. */
const hidden: HealthItem = {
  ...checks,
  state: "dismissed",
  open: false,
  decided: { state: "dismissed", at, bound: "absent" },
};

describe("the health list", () => {
  it("says in its title what is open, and has a row per item with the worst first and a preview of the selected one beside it", () => {
    const { lines, shown, room } = renderList(
      { board: board(all) },
      120,
      30,
      theme,
    );
    expect(lines).toHaveLength(30);
    for (const line of lines) expect(visibleWidth(line)).toBe(120);
    // No row says which Orca runs: that is the ? screen's.
    expect(lines.join("\n")).not.toMatch(/Orca: |abc1234 of/);
    const left = lines.map((line) => part(line, 0, 72));
    expect(left.slice(0, 7)).toEqual([
      "┌ Health · 4 open · 1 stops a build ┐",
      // After the state, whose each is: a dash for what nobody confirmed.
      "› ! stops a build your project No checks yet: a build cannot start",
      "● warning your project An older Orca left a lock on…",
      "● open your project The lint check reads a stale cache",
      "● open Orca itself Orca waits a minute for nothing",
      "◌ being checked – odd output",
      "✓ done your project The test suite leaves a server on…",
    ]);
    // The column is one: every title starts where the others do.
    const starts = lines.slice(1, 7).map((line) =>
      bare(line)
        .replace(">", "")
        .search(/No checks|An older|The lint|Orca waits|odd output|The test/),
    );
    expect(new Set(starts).size).toBe(1);
    const right = lines
      .slice(0, -1)
      .map((line) => part(line, 72))
      .filter(Boolean);
    expect(right).toEqual([
      "┌ No checks yet: a build cannot start ┐",
      "! stops a build · your project",
      "What is wrong",
      ".orca/checks.json is absent.",
      "What happens when you press f",
      "Orca works out the setup script and the",
      "checks again and tries them in a throwaway",
      "worktree. Nothing is installed until you",
      "reply in the chat. A setup script that is",
      "only out of date and still works is kept.",
      "enter shows all of it",
      "└┘",
    ]);
    expect(plain(lines.at(-1) ?? "")).toBe(
      "enter details · f remake setup and checks · x hide · s set up anew ? keys · esc close",
    );
    expect(shown).toBe("checks");
    expect(room).toBe(27);
  });

  it("says whose each item is after its state, and gives that column up before a narrow screen cuts a title for it", () => {
    const rows = (width: number, items = all) =>
      renderList({ board: board(items) }, width, 30, theme).lines.map(plain);
    // Every row has it, in the notifications' words; a signal has a dash.
    expect(rows(100).slice(1, 7)).toEqual([
      "› ! stops a build your project No checks yet: a build cannot start",
      "● warning your project An older Orca left a lock on 20261225-100000-old",
      "● open your project The lint check reads a stale cache",
      "● open Orca itself Orca waits a minute for nothing",
      "◌ being checked – odd output",
      "✓ done your project The test suite leaves a server on port 4100",
    ]);
    // Under 120 columns the column goes before it costs a title its end: the
    // lock's is whole without it at 80 columns, and would not be beside it.
    const narrow = rows(80);
    expect(narrow.slice(1, 7)).toEqual([
      "› ! stops a build No checks yet: a build cannot start",
      "● warning An older Orca left a lock on 20261225-100000-old",
      "● open The lint check reads a stale cache",
      "● open Orca waits a minute for nothing",
      "◌ being checked odd output",
      "✓ done The test suite leaves a server on port 4100",
    ]);
    // The preview of the selected item still says whose it is.
    expect(narrow).toContain("! stops a build · your project");
    // Titles that are whole beside it keep it, on the same screen.
    expect(rows(80, [checks, entry("H-1"), signal]).slice(1, 4)).toEqual([
      "› ! stops a build your project No checks yet: a build cannot start",
      "● open your project The lint check reads a stale cache",
      "◌ being checked – odd output",
    ]);
    // One column decides it: the title has its 35 beside the column, or all of the row.
    expect(rows(72, [checks])[1]).toBe(
      "› ! stops a build your project No checks yet: a build cannot start",
    );
    expect(rows(71, [checks])[1]).toBe(
      "› ! stops a build No checks yet: a build cannot start",
    );
    // It never comes back as the screen gets narrower: a title that is cut
    // anyway is cut without it.
    const long = entry("H-9", { title: "word ".repeat(30).trim() });
    let gone = false;
    for (let width = 119; width >= 30; width--) {
      const has = (rows(width, [checks, long])[1] ?? "").includes(
        "your project",
      );
      if (gone) expect(has).toBe(false);
      gone ||= !has;
    }
    expect(rows(110, [long])[1]).toMatch(/^› ● open word .*…$/);
    // Where the titles would keep fewer than 24 columns it goes, however short they are.
    expect(rows(55, [signal, entry("H-1", { title: "Stale cache" })])).toEqual(
      expect.arrayContaining([
        "› ◌ being checked odd output",
        "● open Stale cache",
      ]),
    );
    // Narrower still, the states' words go too, as before.
    expect(rows(40)[1]).toMatch(/^› ! No checks yet/);
    // From 120 columns it stays, and a long title is cut for it.
    expect(rows(120)[2]).toMatch(
      /^● warning your project An older Orca left a lock on…/,
    );
    // But not where two titles would read alike for it: locks of two objectives.
    const other: HealthItem = {
      ...lock,
      id: "lock:20261225-100001-new:executor",
      title: "An older Orca left a lock on 20261225-100001-new",
    };
    const two = rows(120, [lock, other]);
    expect(two[1]).toMatch(
      /^› ● warning An older Orca left a lock on 20261225-100000-old /,
    );
    expect(two[2]).toMatch(
      /^● warning An older Orca left a lock on 20261225-100001-new\b/,
    );
    // By each pair, not by how many read alike: here one pair would come
    // to read alike for the column while another would come apart.
    const three = [
      "Database migrations fail on the test replica: redis-cluster-01.local",
      "Database migrations fail on the test server: redis-cluster-02.local",
      "Database migrations fail on the test server redis-cluster-03.local",
    ].map((title, at) => entry(`H-4${at}`, { title }));
    for (const row of rows(120, three).slice(1, 4))
      expect(row).toMatch(/^(› )?● open Database/);
    // A signal alone: nobody's, and never the project's.
    expect(rows(100, [signal]).join("\n")).not.toContain("your project");
  });

  it("offers no set up anew in a room while the list is read", () => {
    const hint = (inRoom: boolean) =>
      plain(
        renderList({ board: undefined, inRoom }, 100, 12, theme).lines.at(-1) ??
          "",
      );
    expect(hint(false)).toContain("s set up anew");
    expect(hint(true)).not.toContain("set up anew");
  });

  it("puts the preview below the list under 120 columns, and leaves it out where both do not fit", () => {
    const { lines } = renderList({ board: board(all) }, 80, 24, theme);
    expect(lines).toHaveLength(24);
    for (const line of lines) expect(visibleWidth(line)).toBe(80);
    const text = lines.map(plain);
    expect(text[0]).toBe("┌ Health · 4 open · 1 stops a build ┐");
    expect(text[7]).toBe("└┘");
    expect(text[8]).toBe("┌ No checks yet: a build cannot start ┐");
    expect(text[9]).toBe("! stops a build · your project");
    expect(text.at(-1)).toBe(
      "enter details · f remake setup and checks · x hide ? keys · esc close",
    );
    const low = renderList({ board: board(all) }, 80, 9, theme).lines.map(
      plain,
    );
    expect(low.filter((line) => line.startsWith("┌"))).toHaveLength(1);
    expect(low.at(-1)).toMatch(/esc close$/);
  });

  it("offers only the keys that do something for the selected item", () => {
    expect(offered(checks)).toBe(
      "enter details · f remake setup and checks · x hide · s set up anew",
    );
    expect(offered(lock)).toBe(
      "enter details · f show what to do · x hide · s set up anew",
    );
    expect(offered(entry("H-1"))).toBe(
      "enter details · f new objective (marks this done) · d mark done · x hide · s set up anew",
    );
    expect(offered(entry("H-2", {}, "orca"))).toBe(
      "enter details · f show the suggestion · d mark done · x hide · s set up anew",
    );
    expect(offered(all[5])).toBe(
      "enter details · u open again · s set up anew",
    );
    expect(offered(hidden)).toBe(
      "enter details · u open again · s set up anew",
    );
    expect(offered(signal)).toBe("enter details · s set up anew");
    expect(offered(undefined)).toBe("s set up anew");
    // In its details the same, without the key that opened them.
    expect(offered(entry("H-1"), false)).toBe(
      "f new objective (marks this done) · d mark done · x hide · s set up anew",
    );
    expect(offered(signal, false)).toBe("s set up anew");
    const hint = (selected: string) =>
      plain(
        renderList({ board: board(all), selected }, 120, 20, theme).lines.at(
          -1,
        ) ?? "",
      );
    expect(hint("H-3")).toBe(
      "enter details · u open again · s set up anew ? keys · esc close",
    );
    expect(hint("S-9")).toBe(
      "enter details · s set up anew ? keys · esc close",
    );
    expect(hint("gone")).toBe("s set up anew ? keys · esc close");
  });

  it("says which row the cursor was drawn on, and none where no row fits", () => {
    const drawn = (width: number, height: number, selected?: string) =>
      renderList({ board: board(all), selected }, width, height, theme).shown;
    expect([
      drawn(100, 20, "H-1"),
      drawn(100, 20, "gone"),
      drawn(100, 2, "H-1"),
      drawn(100, 3, "H-1"),
      drawn(100, 4, "H-1"),
    ]).toEqual(["H-1", undefined, undefined, undefined, "H-1"]);
    // Nor where a row has its mark alone, and no column for what names the item.
    expect([6, 7, 9, 10].map((width) => drawn(width, 20, "H-1"))).toEqual([
      undefined,
      undefined,
      undefined,
      "H-1",
    ]);
    const narrow = renderList(
      { board: board(all), selected: "H-1" },
      10,
      20,
      theme,
    );
    expect(plain(narrow.lines.join("\n"))).toMatch(/› . \S/);
  });

  it("fits every width and height it is given, keeps the cursor in view and escape on its last row", () => {
    const many = Array.from({ length: 40 }, (_, index) => entry(`H-${index}`));
    for (const [width, height] of [
      [200, 50],
      [120, 30],
      [119, 30],
      [80, 24],
      [80, 10],
      [40, 12],
      [20, 6],
      [8, 3],
      [3, 2],
      [1, 1],
      [0, 0],
    ] as const) {
      const { lines, shown } = renderList(
        { board: board(many), selected: "H-30" },
        width,
        height,
        theme,
      );
      expect(lines).toHaveLength(height);
      for (const line of lines) expect(visibleWidth(line)).toBe(width);
      if (height > 0 && width >= 3) expect(lines.at(-1)).toContain("esc");
      expect(shown !== undefined).toBe(
        lines.some((line) => line.includes("›")),
      );
      const details = renderDetails(many[0], 0, width, height, theme);
      expect(details.lines).toHaveLength(height);
      for (const line of details.lines) expect(visibleWidth(line)).toBe(width);
      if (height > 0 && width >= 3)
        expect(details.lines.at(-1)).toContain("esc");
    }
    const lines = listLines(
      { board: board(many), selected: "H-30" },
      80,
      12,
      theme,
    );
    expect(lines.filter((line) => line.includes(">"))).toHaveLength(1);
    expect(lines.join("\n")).toMatch(/… \d+ more/);
  });

  it("says once that nothing is open, and in one line each what it could not read and how many records it left out", () => {
    const lines = listLines(
      {
        board: {
          ...board([]),
          failed: "git is\ngone",
          listing: {
            items: [],
            open: 0,
            blocking: 0,
            unread: [
              { dir: "/h", version: 3, broken: 0 },
              { dir: "/o", version: 4, broken: 1 },
            ],
          },
        },
      },
      120,
      12,
      theme,
    ).map(plain);
    expect(lines.filter(Boolean)).toEqual([
      "┌ Health ┐",
      "Nothing is open.",
      "Not all of it could be read: git is gone",
      "8 saved records left out · /health status says why",
      "└┘",
      "s set up anew ? keys · esc close",
    ]);
    const one = listLines(
      {
        board: {
          ...board([]),
          listing: {
            items: [],
            open: 0,
            blocking: 0,
            unread: [{ dir: "/h", version: 0, broken: 1 }],
          },
        },
      },
      120,
      12,
      theme,
    ).join("\n");
    expect(one).toContain("1 saved record left out · /health status says why");
    const reading = listLines({ board: undefined }, 60, 5, theme).map(plain);
    expect(reading).toEqual([
      "┌ Health ┐",
      "Health is being read…",
      "",
      "└┘",
      "s set up anew ? keys · esc close",
    ]);
  });

  it("says of a blocker that was hidden that it is hidden and still stops builds, never that nothing is wrong", () => {
    const done = all[5] as HealthItem;
    const { lines } = renderList(
      { board: board([hidden, done]), selected: "checks" },
      120,
      20,
      theme,
    );
    const text = lines.map((line) => part(line, 0, 72));
    expect(text[0]).toBe("┌ Health · 1 hidden stops a build · nothing open ┐");
    // Where there is no row for that line, the title still says it: first, before what is open.
    const small = renderList(
      { board: board([done, hidden]), selected: done.id },
      30,
      4,
      theme,
    ).lines.map(plain);
    expect(small[0]).toMatch(/^┌ Health · 1 hidden stops a…? ?┐$/);
    expect(small.join("\n")).not.toContain("nothing open");
    // And a narrow one, which cuts its lines, keeps what it means: the words come first.
    const narrow = renderList(
      { board: board([hidden]), selected: hidden.id },
      24,
      12,
      theme,
    ).lines.map(plain);
    expect(narrow.join("\n")).toMatch(/Builds are stopped/);
    expect(text[1]).toBe(
      "› ! hidden, stops a build your project No checks yet: a build…",
    );
    expect(text.at(-3)).toBe(
      "Builds are stopped by 1 hidden item · u on it opens it again",
    );
    expect(lines.join("\n")).not.toContain("Nothing is open");
    expect(plain(lines.at(-1) ?? "")).toBe(
      "enter details · u open again · s set up anew ? keys · esc close",
    );
    const whole = renderDetails(hidden, 0, 120, 30, theme).lines.map(plain);
    expect(whole[1]).toBe("! hidden, stops a build · your project");
    expect(whole.join("\n")).toContain(
      "It still keeps builds from starting: hiding it changed only what is counted as open.",
    );
    // What is only settled says so and no more.
    const calm = renderList({ board: board([done]) }, 120, 20, theme).lines;
    expect(part(calm[0], 0, 72)).toBe("┌ Health · nothing open ┐");
    expect(calm.join("\n")).not.toContain("hidden");
    // A warning that was hidden stops nothing.
    const quiet: HealthItem = {
      ...lock,
      state: "dismissed",
      open: false,
      decided: { state: "dismissed", at, bound: "legacy" },
    };
    const mild = renderList({ board: board([quiet]) }, 120, 20, theme).lines;
    expect(part(mild[0], 0, 72)).toBe("┌ Health · nothing open ┐");
    expect(part(mild[1], 0, 72)).toBe(
      "› · hidden your project An older Orca left a lock on…",
    );
  });

  it("keeps a cause that begins with a tilde whole", () => {
    const home = entry("H-1");
    const odd: HealthItem = {
      ...home,
      entry: {
        ...(home.entry as NonNullable<HealthItem["entry"]>),
        cause: "~/.cache/tool is stale",
      },
    };
    const lines = listLines({ board: board([odd]) }, 120, 20, theme);
    expect(lines.map((line) => part(line, 72))).toContain(
      "~/.cache/tool is stale",
    );
    expect(renderDetails(odd, 0, 120, 30, theme).lines.map(plain)).toContain(
      "~/.cache/tool is stale",
    );
  });

  it("ends a preview that does not fit with how to see all of it, and counts nothing no key scrolls to", () => {
    const lines = listLines(
      { board: board(all), selected: "H-1" },
      120,
      12,
      theme,
    );
    const right = lines.slice(0, -1).map((line) => part(line, 72));
    expect(right.at(-2)).toBe("enter shows all of it");
    expect(right.at(-1)).toBe("└┘");
    expect(lines.join("\n")).not.toContain("more below");
    // With room it follows the text, as before.
    const roomy = listLines(
      { board: board(all), selected: "H-1" },
      120,
      40,
      theme,
    ).map((line) => part(line, 72));
    expect(
      roomy.filter((line) => line === "enter shows all of it"),
    ).toHaveLength(1);
    expect(roomy.at(-3)).toBe("");
  });

  it("draws a record's text as one line of plain text", () => {
    const odd = entry("H-1", { title: "che\x1b[2Jcks\nand more" });
    const lines = listLines({ board: board([odd]) }, 120, 12, theme);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: that none is left is the point.
    expect(bare(lines.join(""))).not.toMatch(/[\x00-\x1f]/);
    expect(part(lines[1], 0, 72)).toBe("› ● open your project checks and more");
    expect(part(lines[0], 72)).toBe("┌ checks and more ┐");
  });
});

describe("an item's details", () => {
  it("shows an entry whole in its box: its state, the cause, the suggested fix, what f does, the evidence, the sightings with the guess as a guess, and last what names the report", () => {
    const { lines, shown } = renderDetails(entry("H-1"), 0, 120, 30, theme);
    for (const line of lines) expect(visibleWidth(line)).toBe(120);
    expect(lines.map(plain).filter(Boolean)).toEqual([
      "┌ The lint check reads a stale cache ┐",
      "● open · your project · seen 3 times",
      "Cause",
      "The lint check reads a stale cache every time",
      "Suggested fix · a small change in your project",
      "Clear the cache before the check runs",
      "What happens when you press f",
      "A new objective is made from this report, and the report is marked done at once, before the fix is built.",
      "The objective researches and plans the work. You answer its plan in the chat.",
      "Once you approve the plan, its build makes and reviews the change.",
      "Evidence",
      "· checks.json: lint",
      "· journal.jsonl 10:02",
      "Seen 3 times",
      "· 2026-12-25 10:00 · lint failed twice, in P2",
      "A guess of whoever noticed it: the cache. The evidence held it partly.",
      "About this report",
      "H-1 · confirmed 2026-12-25 10:00, last seen 2026-12-25 10:00 · Orca 0.3.0 abc1234 · in /r",
      "└┘",
      "f new objective (marks this done) · d mark done · x hide · s set up anew ? keys · esc back",
    ]);
    expect(shown).toBe(true);
    // What a record holds can retitle no window.
    expect(lines.join("\n")).not.toContain("\x1b]0;");
  });

  it("shows a live issue, a decision and a signal for what they are", () => {
    const live = renderDetails(lock, 0, 100, 40, theme).lines.map(plain);
    expect(live.filter(Boolean)).toEqual([
      "┌ An older Orca left a lock on 20261225-100000-old ┐",
      "● warning · your project",
      "What is wrong",
      "The lock has no owner record.",
      "What to do",
      "Remove the directory once no older Orca runs.",
      "What happens when you press f",
      "What to do is shown in the chat, and is yours to do.",
      "About this item",
      "Orca reads this from the repository each time, and takes it off the list once it is fixed.",
      "└┘",
      "f show what to do · x hide · s set up anew ? keys · esc back",
    ]);
    const done = renderDetails(all[5], 0, 100, 60, theme).lines.join("\n");
    expect(done).toContain("done on 2026-12-25 10:00 · objective 20261225-fix");
    // What is decided has no fix to press for.
    expect(done).not.toContain("when you press f");
    expect(done).toMatch(/ u open again · s set up anew +\? keys · esc back/);
    const noted = renderDetails(signal, 0, 100, 40, theme).lines.map(plain);
    expect(noted.filter(Boolean)).toEqual([
      "┌ odd output ┐",
      "◌ being checked · not confirmed",
      "Noticed",
      "odd output",
      "A guess of whoever noticed it: a flaky test.",
      "What came of it",
      "It waits to be checked, or is being checked now.",
      "Nobody confirmed it, so there is nothing to fix or to mark.",
      "About this note",
      "S-9 · seen 2 times, first 2026-12-25 10:00, last 2026-12-25 10:00 · by session",
      "└┘",
      "s set up anew ? keys · esc back",
    ]);
    const gone = renderDetails(undefined, 0, 60, 5, theme);
    expect(gone.lines.map(plain)).toEqual([
      "┌ Health ┐",
      "It is no longer in the list.",
      "",
      "└┘",
      "s set up anew ? keys · esc back",
    ]);
    expect(gone.shown).toBe(false);
  });

  it("scrolls no further than its end, and says how much is below", () => {
    const first = renderDetails(entry("H-1"), 0, 60, 8, theme);
    expect(first).toMatchObject({ room: 5, offset: 0 });
    expect(first.lines.at(-2)).toMatch(/\d+ more below/);
    const end = renderDetails(entry("H-1"), 9999, 100, 8, theme);
    expect(end.offset).toBeGreaterThan(0);
    expect(end.lines.join("\n")).toContain("Orca 0.3.0 abc1234");
    expect(end.lines.join("\n")).not.toContain("more below");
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
    expect(cursor(f.render())).toContain("● open your project The lint check");
    f.send("G");
    expect(cursor(f.render())).toContain("✓ done your project The test suite");
    f.send("j");
    expect(cursor(f.render())).toContain("✓ done your project The test suite");
    f.send("\x1b[H");
    expect(cursor(f.render())).toContain("No checks yet");
    // The wheel and Pi's page keys move it too: the chat beneath never scrolls.
    const scroll = f.def.scroller?.();
    scroll?.({ rows: 2 });
    expect(cursor(f.render())).toContain("● open your project The lint check");
    scroll?.({ pages: 1 });
    expect(cursor(f.render())).toContain("✓ done your project The test suite");
    scroll?.("start");
    expect(cursor(f.render())).toContain("No checks yet");
    // Over the list the wheel moves it; over the preview, which scrolls nowhere, nothing.
    f.render(120, 30);
    scroll?.({ rows: 1 }, { x: 10, y: 3 });
    expect(cursor(f.render(120, 30))).toContain("An older Orca");
    scroll?.({ rows: 1 }, { x: 100, y: 3 });
    expect(cursor(f.render(120, 30))).toContain("An older Orca");
    f.render(80, 24);
    scroll?.({ rows: 1 }, { x: 10, y: 15 });
    expect(cursor(f.render(80, 24))).toContain("An older Orca");
    scroll?.({ rows: -1 }, { x: 10, y: 2 });
    expect(cursor(f.render(80, 24))).toContain("No checks yet");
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
    // It is open: there is nothing to open again, and the key does nothing.
    f.send("u");
    expect(f.mode.switchTo).not.toHaveBeenCalled();
    f.send("f");
    expect(f.acted()).toEqual([
      "/health dismiss checks",
      "/health done H-1",
      "/health dismiss H-1",
      "/health fix H-1",
    ]);
    // A fix talks in the chat: the screen makes way for it.
    expect(f.mode.switchTo).toHaveBeenCalledWith("normal");
    expect(f.source.act.mock.calls[0][1]).toBe(f.mode);
  });

  it("does for a key no more than the last row offers: nothing fixes or marks what is done, nothing marks what the repository says", () => {
    const f = open();
    // What Orca reads from the repository is over once it is fixed: no d.
    f.send("d");
    f.send("u");
    expect(f.acted()).toEqual([]);
    f.send("G");
    expect(cursor(f.render())).toContain("✓ done your project The test suite");
    // A second objective for a report that is done would be one too many.
    for (const key of ["f", "d", "x"]) f.send(key);
    expect(f.acted()).toEqual([]);
    expect(f.mode.switchTo).not.toHaveBeenCalled();
    f.send("u");
    expect(f.acted()).toEqual(["/health reopen H-3"]);
  });

  it("offers and starts no fix from inside an objective, where only a mark is taken, and says where one starts", () => {
    enterRoom({ id: "o", place: { cwd: "/r/o" } } as Room);
    try {
      const f = open();
      const frame = f.render(120, 30);
      expect(plain(frame.at(-1) ?? "")).toBe(
        "enter details · x hide ? keys · esc close",
      );
      expect(frame.join("\n")).not.toContain("when you press f");
      expect(frame.map((line) => part(line, 72)).join(" ")).toContain(
        "A fix starts from the hub, not from inside an objective: leave the",
      );
      f.send("f");
      f.send("s");
      expect(f.acted()).toEqual([]);
      expect(f.mode.switchTo).not.toHaveBeenCalled();
      f.send("\r");
      const whole = f.render(120, 30);
      expect(plain(whole.at(-1) ?? "")).toBe("x hide ? keys · esc back");
      expect(whole.join("\n")).toContain("To fix it");
      f.send("f");
      expect(f.acted()).toEqual([]);
      f.send("x");
      expect(f.acted()).toEqual(["/health dismiss checks"]);
    } finally {
      leaveRoom();
    }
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
    g.def.renderScreen?.(100, 30, theme);
    g.send("\r");
    g.render();
    g.send("s");
    expect(g.acted()).toEqual(["/health setup", "/health setup"]);
    // Before anything was read too.
    const h = open();
    h.set(undefined);
    h.render();
    h.send("s");
    expect(h.acted()).toEqual(["/health setup"]);
  });

  it("acts on nothing for a signal, nor for a selection that is gone", () => {
    const f = open();
    for (let i = 0; i < 4; i++) f.send("j");
    expect(cursor(f.render())).toContain("◌ being checked – odd output");
    for (const key of ["f", "d", "x", "u"]) f.send(key);
    f.send("k");
    expect(cursor(f.render())).toContain("Orca waits");
    // A screen with no room for a row shows no cursor: no key acts.
    f.render(100, 3);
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
    f.send("x");
    expect(f.acted()).toEqual(["/health dismiss checks"]);
  });

  it("opens the selected item with enter, scrolls it, acts from there, and esc goes back", () => {
    const f = open();
    f.send("j");
    f.send("j");
    f.render();
    f.send("\r");
    expect(f.def.screens.depth).toBe(2);
    expect(plain(f.render(80, 10)[0] ?? "")).toBe(
      "┌ The lint check reads a stale cache ┐",
    );
    expect(f.render(80, 10)[1]).toContain("● open · your project");
    expect(f.def.scroller?.()).toBeTypeOf("function");
    f.send("j");
    f.send("j");
    f.send("j");
    expect(f.render(80, 10).join("\n")).not.toContain(" Cause");
    f.def.scroller?.()?.("start");
    expect(f.render(80, 10).join("\n")).toContain(" Cause");
    f.def.scroller?.()?.("end");
    expect(f.render(80, 10).join("\n")).toContain("About this report");
    f.send("d");
    expect(f.acted()).toEqual(["/health done H-1"]);
    // It went from the list meanwhile: said, and no key acts on another.
    f.set([checks]);
    expect(f.render(80, 10)[1]).toContain("no longer in the list");
    f.send("x");
    expect(f.acted()).toHaveLength(1);
    expect(f.def.onEscape?.(f.mode)).toBe(true);
    expect(f.def.screens.depth).toBe(1);
    expect(f.def.onEscape?.(f.mode)).toBe(false);
  });

  it("shows its keys on ?, from the list and from the details, and reads again on r in both", () => {
    const f = open();
    f.send("?");
    const keys = f.render(120, 30).map(plain);
    expect(keys[0]).toBe("┌ Health · keys ┐");
    expect(keys.join("\n")).toMatch(/enter show all of it/);
    expect(keys.join("\n")).toMatch(/u open again what is done or hidden/);
    expect(keys.at(-1)).toBe("esc back");
    // No key acts from there.
    for (const key of ["f", "d", "x", "u"]) f.send(key);
    expect(f.acted()).toEqual([]);
    expect(f.def.onEscape?.(f.mode)).toBe(true);
    // Back, and before the list is drawn again: the last frame was the keys.
    for (const key of ["f", "x", "\r"]) f.def.handleInput(key, f.mode);
    expect(f.acted()).toEqual([]);
    expect(f.def.screens.depth).toBe(1);
    f.render();
    f.send("\r");
    f.render();
    f.send("r");
    expect(f.source.refresh).toHaveBeenCalledTimes(2);
    f.send("?");
    const inside = f.render(120, 30).map(plain).join("\n");
    expect(inside).not.toMatch(/enter show all of it/);
    expect(inside).toMatch(/f fix it as its kind is fixed/);
    expect(f.def.onEscape?.(f.mode)).toBe(true);
    expect(f.def.screens.depth).toBe(2);
  });

  it("draws while nothing was read yet", () => {
    const f = open();
    f.set(undefined);
    expect(f.render(60, 6).join("\n")).toContain("being read");
    for (const key of ["j", "k", "\x1b[H", "G", "\r", "f", "d"]) f.send(key);
    expect(f.acted()).toEqual([]);
  });

  it("starts on the item a notification was opened with, once", () => {
    selectIn("health", "H-2");
    const f = open();
    expect(cursor(f.render())).toContain("Orca waits");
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
    // Nor does a key do for an item what the frame did not offer for it: the
    // hidden one is open again by a read, and no frame said that f fixes it.
    const h = open([hidden]);
    expect(plain(h.render().at(-1) ?? "")).not.toContain("f remake");
    h.set([checks]);
    for (const key of ["f", "d", "x"]) h.def.handleInput(key, h.mode);
    expect(h.acted()).toEqual([]);
    expect(plain(h.render().at(-1) ?? "")).toContain(
      "f remake setup and checks",
    );
    h.def.handleInput("f", h.mode);
    expect(h.acted()).toEqual(["/health fix checks"]);
    // A live issue keeps its id while it becomes another finding: the frame
    // showed checks that may be out of date, and x hides no missing checks
    // before a frame has shown those. In the details too.
    const drifted: HealthItem = {
      ...checks,
      state: "warning",
      title: "The checks may be out of date",
      live: {
        ...(checks.live as NonNullable<HealthItem["live"]>),
        level: "warning",
        title: "The checks may be out of date",
        state: "drifted:abc",
      },
    };
    const l = open([drifted]);
    l.set([checks]);
    l.send("x");
    expect(l.acted()).toEqual([]);
    l.render();
    l.send("x");
    expect(l.acted()).toEqual(["/health dismiss checks"]);
    const d = open([drifted]);
    d.send("\r");
    d.render();
    d.set([checks]);
    d.send("x");
    expect(d.acted()).toEqual([]);
    d.render();
    d.send("x");
    expect(d.acted()).toEqual(["/health dismiss checks"]);
    // And with no frame yet, no row was under any cursor.
    const source = {
      board: () => board([checks]),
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
