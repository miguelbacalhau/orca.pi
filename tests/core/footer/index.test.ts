import type {
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { createFooter } from "../../../src/core/footer/component.ts";
import wireFooter from "../../../src/core/footer/index.ts";

function fixture() {
  const usage = { input: 100, output: 20, cacheRead: 50, cacheWrite: 10 };
  const entries = [
    { type: "message", message: { role: "assistant", usage } },
    { type: "message", message: { role: "toolResult", usage } },
    { type: "compaction", usage },
    { type: "branch_summary", usage },
    { type: "message", message: { role: "user", content: "hello" } },
  ] as unknown as SessionEntry[];
  const ctx = {
    model: { id: "test-model", reasoning: true },
    sessionManager: {
      getCwd: () => "/projects/海/orca",
      getSessionName: () => "Session\nname",
      getEntries: () => entries,
    },
  } as unknown as ExtensionContext;
  const theme = {
    fg: vi.fn((_color: string, value: string) => `\x1b[32m${value}\x1b[39m`),
  } as unknown as Theme;
  const unsubscribe = vi.fn();
  const data = {
    getGitBranch: () => "main",
    getExtensionStatuses: () => new Map([["worker", "Running\njob"]]),
    onBranchChange: vi.fn(() => unsubscribe),
  } as unknown as ReadonlyFooterDataProvider;
  const tui = { requestRender: vi.fn() };
  const thinking = vi.fn(() => "high");
  return { ctx, entries, theme, data, unsubscribe, tui, thinking };
}

describe("single-line footer", () => {
  it("keeps session details and all usage sources, without cost or context", () => {
    const f = fixture();
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    const rows = footer.render(180);
    expect(rows).toHaveLength(1);
    const text = stripTerminalSequences(rows[0] ?? "");
    expect(text).toContain(
      "/projects/海/orca · main · Session name · Running job",
    );
    expect(text).toContain("↑400 ↓80 R200 W40 · test-model · high");
    expect(text).not.toMatch(/[\r\n$%]|\(auto\)|\(sub\)/);
    expect(f.theme.fg).toHaveBeenCalledWith("success", "main");
    expect(f.theme.fg).toHaveBeenCalledWith("warning", "high");
  });

  it("keeps a one-column gutter at either end of the row", () => {
    const f = fixture();
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    for (const width of [180, 52, 40]) {
      const text = stripTerminalSequences(footer.render(width)[0] ?? "");
      expect(visibleWidth(text)).toBe(width);
      expect(text).toMatch(/^ \S.*\S $/u);
    }
  });

  it("keeps extension statuses after dropping the session name and usage", () => {
    const f = fixture();
    f.data.getExtensionStatuses = () => new Map([["orca", "⠋ orca build 1/2"]]);
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    const text = stripTerminalSequences(footer.render(52)[0] ?? "");
    expect(text).toContain("orca · main · ⠋ orca build 1/2");
    expect(text).not.toContain("Session name");
    expect(text).not.toContain("↑");
    expect(text).toContain("test-model · high");
    footer.dispose();
  });

  it("fits every terminal width, keeping the model when details do not fit", () => {
    const f = fixture();
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    for (let width = 0; width <= 180; width++) {
      const rows = footer.render(width);
      expect(rows).toHaveLength(1);
      expect(visibleWidth(rows[0] ?? "")).toBeLessThanOrEqual(width);
    }
    const narrow = stripTerminalSequences(footer.render(40)[0] ?? "");
    expect(narrow).toContain("orca · main");
    expect(narrow).toContain("test-model · high");
    expect(narrow).not.toContain("↑");
  });

  it("reads live session data and releases the branch subscription", () => {
    const f = fixture();
    const footer = createFooter(f.ctx, f.theme, f.data, f.thinking, f.tui);
    f.entries.length = 0;
    f.thinking.mockReturnValue("low");
    expect(stripTerminalSequences(footer.render(180)[0] ?? "")).toMatch(
      /test-model · low/,
    );
    expect(stripTerminalSequences(footer.render(180)[0] ?? "")).not.toContain(
      "↑",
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
