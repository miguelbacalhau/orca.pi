import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ContextUsage,
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  setStatusColor,
  setStatusShorter,
  VERSION_STATUS,
} from "../../../src/core/footer/api.ts";
import { createFooter } from "../../../src/core/footer/component.ts";
import wireFooter from "../../../src/core/footer/index.ts";
import { projectName } from "../../../src/core/footer/project.ts";
import {
  enterRoom,
  leaveRoom,
  type Room,
} from "../../../src/core/modal/api.ts";
import { styleThrough } from "../theme/stub.ts";

function fixture() {
  const context = {
    usage: { tokens: 84_000, contextWindow: 200_000, percent: 42 } as
      | ContextUsage
      | undefined,
  };
  const ctx = {
    model: { id: "test-model", reasoning: true },
    sessionManager: {
      getCwd: () => "/projects/海/orca",
    },
    getContextUsage: () => context.usage,
  } as unknown as ExtensionContext;
  const fg = vi.fn(
    (_color: string, value: string) => `\x1b[32m${value}\x1b[39m`,
  );
  const theme = { fg, style: styleThrough(fg) } as unknown as Theme;
  const unsubscribe = vi.fn();
  const data = {
    getGitBranch: () => "main",
    getExtensionStatuses: () => new Map([["worker", "Running\njob"]]),
    onBranchChange: vi.fn(() => unsubscribe),
  } as unknown as ReadonlyFooterDataProvider;
  const tui = { requestRender: vi.fn() };
  const thinking = vi.fn(() => "high");
  return { ctx, context, theme, data, unsubscribe, tui, thinking };
}

describe("single-line footer", () => {
  it("says the project, the branch, the statuses, the context share and the model, and nothing else", () => {
    const f = fixture();
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    const rows = footer.render(180);
    expect(rows).toHaveLength(1);
    const text = stripTerminalSequences(rows[0] ?? "");
    expect(text).toMatch(
      /^ orca · main · Running job {2,}42\.0% · test-model · high $/,
    );
    expect(text).not.toMatch(/[\r\n]|\(auto\)|\(sub\)/);
    expect(f.theme.fg).toHaveBeenCalledWith("accent", "orca");
    expect(f.theme.fg).toHaveBeenCalledWith("orange", "main");
    expect(f.theme.fg).toHaveBeenCalledWith("muted", "42.0%");
    expect(f.theme.fg).toHaveBeenCalledWith("warning", "high");
  });

  it("colors the context share as Pi does, and says when it is unknown", () => {
    const f = fixture();
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    const share = (percent: number | null) => {
      f.context.usage = { tokens: null, contextWindow: 200_000, percent };
      vi.mocked(f.theme.fg).mockClear();
      footer.render(180);
      return vi
        .mocked(f.theme.fg)
        .mock.calls.find(([, text]) => text.endsWith("%"));
    };
    expect(share(70)).toEqual(["muted", "70.0%"]);
    expect(share(70.5)).toEqual(["warning", "70.5%"]);
    expect(share(90)).toEqual(["warning", "90.0%"]);
    expect(share(91)).toEqual(["error", "91.0%"]);
    expect(share(null)).toEqual(["muted", "?%"]);
    f.context.usage = undefined;
    expect(stripTerminalSequences(footer.render(180)[0] ?? "")).toMatch(
      / {2}test-model · high $/,
    );
  });

  it("fits every terminal width with a one-column gutter, cutting the left side before the model", () => {
    const f = fixture();
    f.data.getExtensionStatuses = () =>
      new Map([["orca", "⠋ orca implement 1/2"]]);
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    for (let width = 0; width <= 180; width++) {
      const rows = footer.render(width);
      expect(rows).toHaveLength(1);
      expect(visibleWidth(rows[0] ?? "")).toBeLessThanOrEqual(width);
    }
    for (const width of [180, 78, 44]) {
      const text = stripTerminalSequences(footer.render(width)[0] ?? "");
      expect(visibleWidth(text)).toBe(width);
      expect(text).toMatch(/^ \S.*\S $/u);
    }
    const whole = stripTerminalSequences(footer.render(63)[0] ?? "");
    expect(whole).toContain("orca · main · ⠋ orca implement 1/2");
    expect(whole).toContain("42.0% · test-model · high");
    const narrow = stripTerminalSequences(footer.render(44)[0] ?? "");
    expect(narrow).toContain("orca · main");
    expect(narrow).not.toContain("implement 1/2");
    expect(narrow).toContain("42.0% · test-model · high");
    footer.dispose();
  });

  it("says in a room where that one works and its statuses, none of the hub's", () => {
    const f = fixture();
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    const row = () => stripTerminalSequences(footer.render(120)[0] ?? "");
    const statuses = new Map<string, string>();
    enterRoom({
      place: { cwd: "/repo/orca-stream", branch: "feature/stream" },
      statuses,
    } as unknown as Room);
    try {
      expect(row().trim()).toBe("orca-stream · feature/stream");
      statuses.set("other", "other: something");
      expect(row()).toContain("other: something");
      expect(row()).not.toContain("Running job");
    } finally {
      leaveRoom();
    }
    expect(row()).toContain("Running job");
  });

  it("says in a room what its session runs, as it says its own outside one, and never the hub's there", () => {
    const f = fixture();
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    /** The right end as drawn, colors and all, and what was painted how. */
    const end = (width = 120) => {
      vi.mocked(f.theme.fg).mockClear();
      const drawn = footer.render(width)[0] ?? "";
      const said = stripTerminalSequences(drawn);
      return {
        said,
        right: drawn.trimEnd().split(/ {2,}/).at(-1),
        painted: vi
          .mocked(f.theme.fg)
          .mock.calls.filter(([, text]) =>
            /%$|model$|^high$|^orca 0/.test(text),
          ),
      };
    };
    const hub = end();
    expect(hub.said).toMatch(/ {2}42\.0% · test-model · high $/);
    const room: { runs?: Room["runs"] } = {};
    const statuses = new Map<string, string>();
    enterRoom({
      place: { cwd: "/repo/orca-stream", branch: "feature/stream" },
      statuses,
      get runs() {
        return room.runs;
      },
    } as unknown as Room);
    try {
      // Not known yet: nothing, and not what the hub runs.
      expect(end().said.trim()).toBe("orca-stream · feature/stream");
      // The same values are the same columns in the same colors.
      room.runs = {
        context: { percent: 42 },
        model: "test-model",
        thinking: "high",
      };
      expect(end().right).toBe(hub.right);
      expect(end().painted).toEqual(hub.painted);
      expect(end().painted).toEqual([
        ["muted", "42.0%"],
        ["accent", "test-model"],
        ["warning", "high"],
      ]);
      // Its own, whatever the hub's are, by Pi's thresholds.
      const share = (percent: number | null) => {
        room.runs = { context: { percent }, model: "room-model" };
        const { said, painted } = end();
        expect(said).not.toMatch(/test-model|high|42\.0%/);
        return painted[0];
      };
      expect(share(70)).toEqual(["muted", "70.0%"]);
      expect(share(70.5)).toEqual(["warning", "70.5%"]);
      expect(share(90)).toEqual(["warning", "90.0%"]);
      expect(share(91)).toEqual(["error", "91.0%"]);
      expect(share(null)).toEqual(["muted", "?%"]);
      // A model that does not reason has no level, and no share is none.
      room.runs = { model: "room\nmodel\x07" };
      expect(end().said).toMatch(/feature\/stream {2,}room model $/);
      // A session with no model reads as the hub does with none.
      room.runs = {};
      const none = end();
      leaveRoom();
      (f.ctx as { model: unknown }).model = undefined;
      f.context.usage = undefined;
      expect(none.right).toBe(end().right);
      expect(none.said).toMatch(/ {2}no-model $/);
    } finally {
      leaveRoom();
    }
  });

  it("keeps what a room's session runs on a narrow row, after the other Orca and the statuses gave way", () => {
    const f = fixture();
    const full = "! 4 need you · gear-sockets: Build plan 1?";
    f.data.getExtensionStatuses = () =>
      new Map([[VERSION_STATUS, "orca 1a2b3c4"]]);
    setStatusShorter("waits-test", (text) =>
      text === full ? ["! 4 need you"] : [],
    );
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    const row = (width: number) =>
      stripTerminalSequences(footer.render(width)[0] ?? "");
    enterRoom({
      place: { cwd: "/repo/orca-stream", branch: "feature/stream" },
      statuses: new Map([
        [VERSION_STATUS, "orca 0000000+"],
        ["waits-test", full],
      ]),
      runs: { context: { percent: 7 }, model: "room-model", thinking: "low" },
    } as unknown as Room);
    try {
      const left = ` orca-stream · feature/stream · ${full}`;
      const runs = "7.0% · room-model · low";
      const whole = `${left}  ${runs} · orca 0000000+ `;
      // The other Orca comes after the model, and is the first to go.
      expect(row(visibleWidth(whole))).toBe(whole);
      expect(row(visibleWidth(whole) - 1).replace(/ {2,}/, "  ")).toBe(
        `${left}  ${runs} `,
      );
      // Then the status says less, and then the left side is cut.
      const less = ` orca-stream · feature/stream · ! 4 need you  ${runs} `;
      expect(row(visibleWidth(less))).toBe(less);
      expect(row(visibleWidth(less) - 8)).toContain(
        `... · ! 4 need you  ${runs} `,
      );
      for (let width = 0; width <= visibleWidth(whole); width++) {
        expect(visibleWidth(footer.render(width)[0] ?? "")).toBeLessThanOrEqual(
          width,
        );
        if (width >= visibleWidth(runs) + 2) expect(row(width)).toContain(runs);
        expect(row(width)).not.toMatch(/test-model|42\.0%|high/);
      }
    } finally {
      leaveRoom();
    }
  });

  it("says which Orca runs only of a room whose session runs another, dim at the right end, and leaves it out first", () => {
    const f = fixture();
    const own = new Map([
      [VERSION_STATUS, "orca 1a2b3c4"],
      ["worker", "Running"],
    ]);
    f.data.getExtensionStatuses = () => own;
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    const row = (width: number) =>
      stripTerminalSequences(footer.render(width)[0] ?? "");
    // Never its own.
    expect(row(180)).toMatch(/^ orca · main · Running {2,}.*high $/);
    expect(row(180)).not.toContain("1a2b3c4");

    const statuses = new Map([[VERSION_STATUS, "orca 1a2b3c4"]]);
    enterRoom({
      place: { cwd: "/repo/orca-stream", branch: "feature/stream" },
      statuses,
    } as unknown as Room);
    try {
      // The same Orca is none to tell of.
      expect(row(120).trim()).toBe("orca-stream · feature/stream");
      statuses.set(VERSION_STATUS, "orca 0000000+");
      expect(row(120)).toMatch(
        /^ orca-stream · feature\/stream +orca 0000000\+ $/,
      );
      expect(f.theme.fg).toHaveBeenCalledWith("dim", "orca 0000000+");
      expect(row(34).trim()).toBe("orca-stream · feature/stream");
      // With nothing at the right end, the left side has the row to itself.
      const width = visibleWidth(" orca-stream · feature/stream ");
      expect(row(width)).toBe(" orca-stream · feature/stream ");
      expect(row(width - 1)).toBe(" orca-stream · feature/st... ");
      // Nor one that cannot be compared: the hub's own is not read yet.
      own.delete(VERSION_STATUS);
      expect(row(120).trim()).toBe("orca-stream · feature/stream");
      // Nor while the session has not said its own.
      own.set(VERSION_STATUS, "orca 1a2b3c4");
      statuses.delete(VERSION_STATUS);
      expect(row(120).trim()).toBe("orca-stream · feature/stream");
    } finally {
      leaveRoom();
    }
  });

  it("draws a status in the color its extension registered, else muted", () => {
    const f = fixture();
    f.data.getExtensionStatuses = () =>
      new Map([
        ["worker", "\x1b[31mRunning\x1b[39m"],
        ["orca-test", "! needs input"],
      ]);
    setStatusColor("orca-test", (text) =>
      text.startsWith("!") ? "warning" : undefined,
    );
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    footer.render(180);
    expect(f.theme.fg).toHaveBeenCalledWith("muted", "Running");
    expect(f.theme.fg).toHaveBeenCalledWith("warning", "! needs input");
  });

  it("shortens a status that may say less before anything else is cut: its end first, then by what it says instead", () => {
    const f = fixture();
    const full = "! 4 need you · gear-sockets: Build plan 1?";
    const forms = ["! 4 need you · gear-sockets", "! 4 need you"];
    // Set first, and still drawn after the others.
    f.data.getExtensionStatuses = () =>
      new Map([
        ["waits-test", full],
        ["worker", "Running"],
      ]);
    setStatusShorter("waits-test", (text) => (text === full ? forms : []));
    setStatusColor("waits-test", (text) =>
      text === full ? "warning" : undefined,
    );
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    const drawn = (width: number) =>
      stripTerminalSequences(footer.render(width)[0] ?? "");
    /** The row with the gap between its sides as two columns. */
    const row = (width: number) => drawn(width).replace(/ {2,}(?=42)/, "  ");
    const right = "  42.0% · test-model · high ";
    const lead = " orca · main · Running · ";
    const whole = visibleWidth(lead + full + right);
    expect(row(whole)).toBe(lead + full + right);
    // Its text is cut, and it keeps the color of all it has to say.
    vi.mocked(f.theme.fg).mockClear();
    expect(row(whole - 1)).toBe(
      `${lead}! 4 need you · gear-sockets: Build plan…${right}`,
    );
    expect(f.theme.fg).toHaveBeenCalledWith(
      "warning",
      "! 4 need you · gear-sockets: Build plan…",
    );
    // Between two words, never inside one.
    for (const less of [3, 7])
      expect(row(whole - less).trimEnd()).toMatch(
        /^ orca · main · Running · ! 4 need you · gear-sockets: Build… {2,}42\.0% · test-model · high$/,
      );
    // Where no word more fits, the name alone, for as long as it fits, and
    // then the count.
    const named = visibleWidth(lead + forms[0] + right);
    for (let width = whole - 8; width >= named; width--)
      expect(row(width).trimEnd()).toMatch(
        /^ orca · main · Running · ! 4 need you · gear-sockets {2,}42\.0% · test-model · high$/,
      );
    const counted = visibleWidth(lead + forms[1] + right);
    for (let width = named - 1; width >= counted; width--)
      expect(row(width).trimEnd()).toMatch(
        /^ orca · main · Running · ! 4 need you {2,}42\.0% · test-model · high$/,
      );
    // Narrower still, the count outlasts where one is, and the model both.
    const tight = row(counted - 8);
    expect(tight).toContain("... · ! 4 need you  42.0% · test-model · high");
    expect(tight).not.toContain("Running");
    for (let width = 0; width <= whole; width++) {
      expect(visibleWidth(footer.render(width)[0] ?? "")).toBeLessThanOrEqual(
        width,
      );
      if (width >= visibleWidth(right) + 1)
        expect(row(width)).toContain("42.0% · test-model · high");
    }
    expect(row(visibleWidth(right) + 14).trimStart()).toMatch(/^! 4 need you /);

    // In a room that says nothing at the right end, what is left of it has
    // the row to itself, to the last column.
    f.data.getExtensionStatuses = () => new Map();
    enterRoom({
      place: { cwd: "/repo/orca-stream", branch: "feature/stream" },
      statuses: new Map([["waits-test", full]]),
    } as unknown as Room);
    try {
      expect(drawn(14)).toBe(" ! 4 need you ");
      expect(drawn(13)).toBe(" ! 4 need... ");
      expect(drawn(22)).toBe(" or... · ! 4 need you ");
    } finally {
      leaveRoom();
    }

    // What it says instead is cleaned as the status is: one row, no controls.
    const dirty = "dirty status that is long enough to give way";
    setStatusShorter("dirty-test", () => ["dirty\nsta\x07tus\x1b[2J", "\x07"]);
    f.data.getExtensionStatuses = () => new Map([["dirty-test", dirty]]);
    const narrow = footer.render(58);
    expect(narrow).toHaveLength(1);
    expect(stripTerminalSequences(narrow[0] ?? "")).toMatch(
      /^ orca · main · dirty status {2,}42/,
    );
    // biome-ignore lint/suspicious/noControlCharactersInRegex: that none is left is the point.
    expect(narrow[0]?.replace(/\x1b\[\d+m/g, "")).not.toMatch(/[\x00-\x1f]/);

    // With a text it has nothing shorter for it is a status like any other.
    f.data.getExtensionStatuses = () =>
      new Map([
        ["waits-test", "another text"],
        ["worker", "Running"],
      ]);
    expect(row(70)).toMatch(/^ orca · main · another text · Running {2}42/);
    expect(row(62)).toMatch(/^ orca · main · another text · R\.\.\. {2}42/);
  });

  it("reads live session data and releases the branch subscription", () => {
    const f = fixture();
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    f.thinking.mockReturnValue("low");
    expect(stripTerminalSequences(footer.render(180)[0] ?? "")).toMatch(
      /test-model · low/,
    );
    const callback = vi.mocked(f.data.onBranchChange).mock.calls[0]?.[0];
    callback?.();
    expect(f.tui.requestRender).toHaveBeenCalledOnce();
    footer.dispose();
    expect(f.unsubscribe).toHaveBeenCalledOnce();
  });

  it("installs on each TUI session and leaves print sessions alone", () => {
    const on = vi.fn();
    wireFooter({
      on,
      getThinkingLevel: () => "high",
    } as unknown as ExtensionAPI);
    const start = on.mock.calls[0]?.[1];
    const first = vi.fn();
    const second = vi.fn();
    start({}, { mode: "print", ui: { setFooter: first } });
    expect(first).not.toHaveBeenCalled();
    start({}, { mode: "tui", ui: { setFooter: first } });
    start({}, { mode: "tui", ui: { setFooter: second } });
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });
});

describe("the project's name", () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-footer-")),
  );
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = (...parts: string[]) => {
    const at = path.join(root, ...parts);
    fs.mkdirSync(at, { recursive: true });
    return at;
  };
  /** A worktree at `at` of the repository whose Git directory is `git`, as git links one. */
  const worktree = (git: string, ...at: string[]) => {
    const made = dir(...at);
    const own = dir(git, "worktrees", path.basename(made));
    fs.writeFileSync(path.join(made, ".git"), `gitdir: ${own}\n`);
    fs.writeFileSync(path.join(own, "commondir"), "../..\n");
    return made;
  };

  it("is the repository's, whichever worktree of it one is in and whatever its branch", () => {
    // The bare layout: every checkout beside `.bare`, often named as its branch.
    const bare = path.join("dev", "orca.pi", ".bare");
    fs.writeFileSync(
      path.join(dir("dev", "orca.pi"), ".git"),
      "gitdir: ./.bare\n",
    );
    dir(bare);
    expect(projectName(worktree(bare, "dev", "orca.pi", "main"), root)).toBe(
      "orca.pi",
    );
    // An objective's worktree, as a room has it, and a branch with a slash.
    expect(
      projectName(worktree(bare, "dev", "orca.pi", "gear-sockets"), root),
    ).toBe("orca.pi");
    expect(
      projectName(worktree(bare, "dev", "orca.pi", "feat", "footer"), root),
    ).toBe("orca.pi");
    expect(projectName(dir("dev", "orca.pi"), root)).toBe("orca.pi");
    // A plain clone, a directory in it, and a worktree of it elsewhere.
    dir("dev", "foo", ".git");
    expect(projectName(dir("dev", "foo"), root)).toBe("foo");
    expect(projectName(dir("dev", "foo", "packages", "a"), root)).toBe("foo");
    expect(
      projectName(
        worktree(path.join("dev", "foo", ".git"), "trees", "x"),
        root,
      ),
    ).toBe("foo");
    // A submodule is its own, also one that lies in a directory `worktrees`:
    // what makes a worktree is git's `commondir`, never a name on the way.
    const lib = dir("dev", "foo", "worktrees", "lib");
    dir("dev", "foo", ".git", "modules", "worktrees", "lib");
    fs.writeFileSync(
      path.join(lib, ".git"),
      "gitdir: ../../.git/modules/worktrees/lib\n",
    );
    expect(projectName(lib, root)).toBe("lib");
    // A bare `bar.git` with its worktrees anywhere.
    dir("dev", "bar.git");
    expect(
      projectName(worktree(path.join("dev", "bar.git"), "trees", "y"), root),
    ).toBe("bar");
  });

  it("is the directory's own name outside a repository, and ~ at home", () => {
    expect(projectName(dir("notes", "2026"), root)).toBe("2026");
    expect(projectName(root, root)).toBe("~");
    // A repository of the home directory itself names nothing under it.
    dir(".git");
    expect(projectName(dir("notes", "2026"), root)).toBe("2026");
    expect(projectName(root, root)).toBe("~");
    expect(projectName("/", root)).toBe("/");
    // A `.git` that says nothing is no repository.
    fs.writeFileSync(path.join(dir("odd"), ".git"), "nothing\n");
    expect(projectName(dir("odd"), root)).toBe("odd");
  });

  it("is drawn without what a directory's name may hold to move the cursor or ring", () => {
    // The checkout's own path is clean; the repository's is not.
    const cwd = worktree(
      path.join("dev", "be\x07ll\x1b[2Jow", ".bare"),
      "clean",
    );
    expect(projectName(cwd, root)).toContain("\x07");
    const f = fixture();
    f.ctx.sessionManager.getCwd = () => cwd;
    f.data.getGitBranch = () => "ma\x07in\ttab";
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    const row = footer.render(120)[0] ?? "";
    expect(stripTerminalSequences(row)).toMatch(/^ bellow · main tab · /);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: that none is left is the point.
    expect(row.replace(/\x1b\[\d+m/g, "")).not.toMatch(/[\x00-\x1f\x7f]/);
  });
});
