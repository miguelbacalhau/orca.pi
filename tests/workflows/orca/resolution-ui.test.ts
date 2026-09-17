import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  createResolutionComponent,
  requestCorrection,
} from "../../../workflows/orca/resolution-ui.ts";
import { approvalUI } from "./fixture.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as Theme;
function open(rows = 24, signal?: AbortSignal) {
  const terminal = { rows };
  const done = vi.fn();
  const component = createResolutionComponent({
    tui: { terminal, requestRender() {} } as TUI,
    theme,
    title: "Specification: Live agents",
    problem:
      "Agents in custom storage disappear after reload.\n\n" +
      Array.from({ length: 100 }, (_, i) => `Finding ${i + 1}`).join("\n"),
    signal,
    done,
  });
  return { component, done, terminal };
}
describe("retry correction form", () => {
  it.each([
    [80, 24],
    [40, 12],
    [24, 8],
  ])(
    "keeps the problem and correction field visible at %i by %i",
    (width, rows) => {
      const { component } = open(rows);
      const lines = component.render(width);
      expect(lines.length).toBeLessThanOrEqual(rows - 2);
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      expect(lines.join("\n")).toContain("Agents in custom");
      expect(lines.join("\n")).toContain("Your correction");
      expect(lines.join("\n")).not.toMatch(/Resolve|Pause|\[Decline\]/);
      component.dispose();
    },
  );
  it("scrolls findings without losing typed input and submits it exactly once", () => {
    const { component, done, terminal } = open();
    component.focused = true;
    component.render(80);
    component.handleInput?.("Remember custom roots across reload");
    component.handleInput?.("\u001b[6~");
    const scrolled = component.render(80).join("\n");
    expect(scrolled).not.toContain("Agents in custom");
    expect(scrolled).toContain("Remember custom roots across reload");
    terminal.rows = 10;
    expect(component.render(40).length).toBeLessThanOrEqual(8);
    component.handleInput?.("\r");
    component.handleInput?.("\r");
    expect(done).toHaveBeenCalledExactlyOnceWith(
      "Remember custom roots across reload",
    );
  });
  it.each(["\u001b", "\u0003", "\r"])(
    "leaves the request pending on cancellation or empty input",
    (key) => {
      const { component, done } = open();
      component.handleInput?.(key);
      expect(done).toHaveBeenCalledExactlyOnceWith(undefined);
    },
  );
  it("closes on abort and removes listeners", async () => {
    const custom = vi.fn(approvalUI(() => {}));
    const ctx = { mode: "tui", ui: { custom } } as unknown as ExtensionContext;
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, "removeEventListener");
    const pending = requestCorrection(
      ctx,
      "Spec",
      "Saved blocker",
      abort.signal,
    );
    expect(custom).toHaveBeenCalledWith(expect.any(Function), {
      overlay: true,
      overlayOptions: { width: "100%", margin: 1 },
    });
    abort.abort();
    await expect(pending).resolves.toBeUndefined();
    expect(remove).toHaveBeenCalled();
    await expect(
      requestCorrection(ctx, "Spec", "Saved blocker", abort.signal),
    ).resolves.toBeUndefined();
    expect(custom).toHaveBeenCalledOnce();
  });
});
