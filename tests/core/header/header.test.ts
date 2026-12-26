import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ORCA_ART } from "../../../src/core/header/art.ts";
import { createHeader } from "../../../src/core/header/component.ts";
import wireHeader from "../../../src/core/header/index.ts";
import { registerMode } from "../../../src/core/modal/api.ts";

const theme = {
  fg: vi.fn((_color: string, value: string) => `\x1b[32m${value}\x1b[39m`),
  bold: (value: string) => `\x1b[1m${value}\x1b[22m`,
} as unknown as Theme;
const hints = () => [
  { key: "o", description: "objectives" },
  { key: "/obj new", description: "start an objective" },
];
const plain = (rows: string[]) =>
  rows.map((row) => stripTerminalSequences(row));

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/modal-registry")
  ];
});

describe("orca greeting header", () => {
  it("puts the wordmark and keys to the right of the art on a roomy terminal", () => {
    const rows = plain(
      createHeader(theme, "1.2.3", hints, () => 50).render(120),
    );
    expect(rows).toHaveLength(ORCA_ART.length);
    const artWidth = Math.max(...ORCA_ART.map((row) => row.length));
    for (const [i, row] of rows.entries()) {
      expect(row.startsWith(ORCA_ART[i] ?? "?")).toBe(true);
    }
    const wordmark = rows.findIndex((row) =>
      row.slice(artWidth).trimStart().startsWith("▄▀▀▄ █▀▀▄"),
    );
    expect(wordmark).toBeGreaterThan(0);
    expect(rows[wordmark]?.indexOf("▄▀▀▄ █▀▀▄")).toBeGreaterThan(artWidth);
    const beside = rows.slice(wordmark).join("\n");
    expect(beside).toContain("on pi v1.2.3");
    expect(beside).toMatch(/o +objectives/);
    expect(beside).toMatch(/\/obj new +start an objective/);
    expect(theme.fg).toHaveBeenCalledWith("accent", "▓████");
    expect(theme.fg).toHaveBeenCalledWith("dim", "░░░░░░");
  });

  it("drops the art when the terminal is too narrow or too short", () => {
    for (const [width, rows] of [
      [60, 50],
      [120, 20],
    ] as const) {
      const out = plain(
        createHeader(theme, "1.2.3", hints, () => rows).render(width),
      );
      expect(out.join("\n")).not.toContain("█▓");
      expect(out[0]).toBe("▄▀▀▄ █▀▀▄ ▄▀▀▀ ▄▀▀▄");
    }
  });

  it("never renders past the given width", () => {
    const header = createHeader(theme, "1.2.3", hints, () => 50);
    for (const width of [1, 8, 30, 76, 80, 200]) {
      for (const row of header.render(width)) {
        expect(visibleWidth(row)).toBeLessThanOrEqual(width);
      }
    }
  });

  it("lists the objective view's key and /obj new from the live registry", () => {
    let start:
      | ((e: SessionStartEvent, ctx: ExtensionContext) => void)
      | undefined;
    wireHeader({
      on: (_event: string, handler: typeof start) => {
        start = handler;
      },
    } as unknown as ExtensionAPI);
    registerMode({ name: "obj", entryKey: "o", handleInput: () => {} });
    const setHeader = vi.fn();
    start?.({ type: "session_start", reason: "startup" }, {
      mode: "tui",
      ui: { setHeader },
    } as unknown as ExtensionContext);
    const factory = setHeader.mock.calls[0]?.[0];
    const header = factory({ terminal: { rows: 50 } }, theme);
    const rows = plain(header.render(120)).join("\n");
    expect(rows).toMatch(/o +objectives/);
    expect(rows).toMatch(/\/obj new +start an objective/);
    expect(rows).not.toContain("/orca");
  });

  it("installs the header only in the TUI", () => {
    let start:
      | ((e: SessionStartEvent, ctx: ExtensionContext) => void)
      | undefined;
    const pi = {
      on: (_event: string, handler: typeof start) => {
        start = handler;
      },
    } as unknown as ExtensionAPI;
    wireHeader(pi);
    const setHeader = vi.fn();
    const event = {
      type: "session_start",
      reason: "startup",
    } as SessionStartEvent;
    start?.(event, {
      mode: "print",
      ui: { setHeader },
    } as unknown as ExtensionContext);
    expect(setHeader).not.toHaveBeenCalled();
    start?.(event, {
      mode: "tui",
      ui: { setHeader },
    } as unknown as ExtensionContext);
    expect(setHeader).toHaveBeenCalledOnce();
  });
});
