import type {
  ContextUsage,
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  setStatusColor,
  VERSION_STATUS,
} from "../../../src/core/footer/api.ts";
import { createFooter } from "../../../src/core/footer/component.ts";
import wireFooter from "../../../src/core/footer/index.ts";
import {
  enterRoom,
  leaveRoom,
  type Room,
} from "../../../src/core/modal/api.ts";
import { styleThrough } from "../theme/stub.ts";

function fixture() {
  const usage = {
    input: 100,
    output: 20,
    cacheRead: 50,
    cacheWrite: 10,
    cost: { total: 0.02 },
  };
  const entries = [
    { type: "message", message: { role: "assistant", usage } },
    { type: "message", message: { role: "toolResult", usage } },
    { type: "compaction", usage },
    { type: "branch_summary", usage },
    { type: "usage", usage },
    { type: "message", message: { role: "user", content: "hello" } },
  ] as unknown as SessionEntry[];
  const context = {
    usage: { tokens: 84_000, contextWindow: 200_000, percent: 42 } as
      | ContextUsage
      | undefined,
  };
  const ctx = {
    model: { id: "test-model", reasoning: true },
    sessionManager: {
      getCwd: () => "/projects/海/orca",
      getSessionName: () => "Session\nname",
      getEntries: () => entries,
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
  return { ctx, entries, context, theme, data, unsubscribe, tui, thinking };
}

describe("single-line footer", () => {
  it("keeps session details, every usage source, and the context share, and never a cost", () => {
    const f = fixture();
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    const rows = footer.render(180);
    expect(rows).toHaveLength(1);
    const text = stripTerminalSequences(rows[0] ?? "");
    expect(text).toContain(
      "/projects/海/orca · main · Session name · Running job",
    );
    expect(text).toContain("↑500 ↓100 R250 W50 · 42.0% · test-model · high");
    // The fixture's entries are priced; the footer shows tokens only.
    expect(JSON.stringify(f.entries)).toContain('"cost"');
    expect(text).not.toContain("$");
    expect(text).not.toMatch(/[\r\n]|\(auto\)|\(sub\)/);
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
    expect(stripTerminalSequences(footer.render(180)[0] ?? "")).toContain(
      "W50 · test-model · high",
    );
  });

  it("fits every terminal width with a one-column gutter, dropping the tokens before the model", () => {
    const f = fixture();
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
    // The tokens stay while there is room, and no width shows a cost.
    const roomy = stripTerminalSequences(footer.render(78)[0] ?? "");
    expect(roomy).toContain("↑500 ↓100 R250 W50 · 42.0% · test-model");
    for (let width = 0; width <= 180; width++)
      expect(footer.render(width)[0] ?? "").not.toContain("$");
    const narrow = stripTerminalSequences(footer.render(44)[0] ?? "");
    expect(narrow).toContain("orca · main");
    expect(narrow).toContain("42.0% · test-model · high");
    expect(narrow).not.toContain("↑");

    // Extension statuses outlast the session name and usage.
    f.data.getExtensionStatuses = () =>
      new Map([["orca", "⠋ orca implement 1/2"]]);
    const text = stripTerminalSequences(footer.render(63)[0] ?? "");
    expect(text).toContain("orca · main · ⠋ orca implement 1/2");
    expect(text).not.toContain("Session name");
    expect(text).not.toContain("↑");
    expect(text).toContain("42.0% · test-model · high");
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
      expect(row().trim()).toBe("/repo/orca-stream · feature/stream");
      statuses.set("other", "other: something");
      expect(row()).toContain("other: something");
      expect(row()).not.toContain("Running job");
    } finally {
      leaveRoom();
    }
    expect(row()).toContain("Running job");
  });

  it("draws the version dim at the right end, in a room that session's, and leaves it out first", () => {
    const f = fixture();
    f.data.getExtensionStatuses = () =>
      new Map([
        [VERSION_STATUS, "orca 1a2b3c4"],
        ["worker", "Running"],
      ]);
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    const row = (width: number) =>
      stripTerminalSequences(footer.render(width)[0] ?? "");
    expect(row(180)).toMatch(
      /Session name · Running {2,}.*high · orca 1a2b3c4 $/,
    );
    expect(f.theme.fg).toHaveBeenCalledWith("dim", "orca 1a2b3c4");
    // Everything else is as without it, at the width that just holds that.
    const whole = visibleWidth(row(180).replace(/ {2,}/, "  "));
    expect(row(whole)).toContain("orca 1a2b3c4");
    const without = row(whole - 1);
    expect(without).not.toContain("1a2b3c4");
    expect(without).toContain("Session name · Running");
    expect(without).toContain("↑500 ↓100 R250 W50 · 42.0% · test-model · high");

    enterRoom({
      place: { cwd: "/repo/orca-stream", branch: "feature/stream" },
      statuses: new Map([[VERSION_STATUS, "orca 0000000+"]]),
    } as unknown as Room);
    try {
      expect(row(120)).toMatch(
        /^ \/repo\/orca-stream · feature\/stream +orca 0000000\+ $/,
      );
      expect(row(34).trim()).toBe("orca-stream · feature/stream");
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

  it("reads live session data and releases the branch subscription", () => {
    const f = fixture();
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    f.entries.length = 0;
    f.thinking.mockReturnValue("low");
    expect(stripTerminalSequences(footer.render(180)[0] ?? "")).toMatch(
      /test-model · low/,
    );
    const empty = stripTerminalSequences(footer.render(180)[0] ?? "");
    expect(empty).not.toContain("↑");
    expect(empty).not.toContain("$");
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
