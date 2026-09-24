import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { holdRender } from "../../../src/core/worktree/render-hold.ts";

/** A TUI whose frames are counted, with `doRender` on its prototype as pi-tui's is. */
class FakeTui {
  frames = 0;
  requestRender() {
    this.doRender();
  }
  doRender() {
    this.frames++;
  }
}

function fakeUi(tui: FakeTui | undefined) {
  const setWidget = vi.fn((_key: string, content: unknown) => {
    if (typeof content === "function" && tui !== undefined) content(tui, {});
  });
  return { ui: { setWidget } as unknown as ExtensionUIContext, setWidget };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("holdRender", () => {
  it("drops frames while held and draws one on release", () => {
    const tui = new FakeTui();
    const { ui, setWidget } = fakeUi(tui);
    const release = holdRender(ui);
    expect(setWidget).toHaveBeenLastCalledWith(
      "worktree-render-hold",
      undefined,
    );
    tui.requestRender();
    tui.requestRender();
    expect(tui.frames).toBe(0);
    release();
    expect(tui.frames).toBe(1);
    tui.requestRender();
    expect(tui.frames).toBe(2);
  });

  it("releases only once", () => {
    const tui = new FakeTui();
    const release = holdRender(fakeUi(tui).ui);
    release();
    release();
    expect(tui.frames).toBe(1);
  });

  it("lets go on its own when the switch stalls", () => {
    vi.useFakeTimers();
    const tui = new FakeTui();
    holdRender(fakeUi(tui).ui);
    vi.advanceTimersByTime(1999);
    expect(tui.frames).toBe(0);
    vi.advanceTimersByTime(1);
    expect(tui.frames).toBe(1);
  });

  it("is a no-op when no TUI is handed over", () => {
    expect(() => holdRender(fakeUi(undefined).ui)()).not.toThrow();
  });
});
