import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import subagentsExtension from "../../../src/core/subagents/index.ts";
import type { AgentMetadata } from "../../../src/core/subagents/types.ts";
import { createAgentsViewerComponent } from "../../../src/core/subagents/viewer.ts";

const ESC = "\u001b";
const CR = "\r";
const DOWN = `${ESC}[B`;

/**
 * The viewer is terminal-bound but not terminal-dependent: a `requestRender`
 * callback, an `fg`/`bold` theme, a fake reader, and vitest's fake timers cover
 * the list, the tail, and the polling lifecycle. Visual layout stays the job of
 * the subagents-demo manual procedure.
 */

const theme = {
  fg: (_c: string, t: string) => t,
  bold: (t: string) => t,
} as unknown as Theme;

function makeTui() {
  let renders = 0;
  return {
    tui: {
      requestRender: () => {
        renders++;
      },
    } as unknown as TUI,
    renderCount: () => renders,
  };
}

const DIR = path.join("/tmp", "w4-subagents");
const POLL_MS = 500;

const alpha: AgentMetadata = {
  id: "20260830-100000-alpha-agent-aaa111",
  name: "alpha-agent",
  description: "the newer one",
  pid: 4242,
  model: "anthropic/claude",
  cwd: "/repo",
  status: "running",
  startedAt: "2026-08-30T10:00:00.000Z",
};
const beta: AgentMetadata = {
  id: "20260830-090000-beta-agent-bbb222",
  name: "beta-agent",
  description: "the older one",
  pid: 4243,
  model: null,
  cwd: "/repo",
  status: "completed",
  startedAt: "2026-08-30T09:00:00.000Z",
  endedAt: "2026-08-30T09:05:00.000Z",
};

const outputFile = (agent: AgentMetadata) => path.join(DIR, `${agent.id}.txt`);

function openViewer(agents: AgentMetadata[] = [alpha, beta]) {
  const { tui, renderCount } = makeTui();
  const files = new Map<string, string>();
  let reads: string[] = [];
  let doneCalls = 0;
  const viewer = createAgentsViewerComponent({
    tui,
    theme,
    agents,
    dir: DIR,
    readFile: (file) => {
      reads.push(file);
      return files.get(file) ?? "";
    },
    pollIntervalMs: POLL_MS,
    done: () => {
      doneCalls++;
    },
  });
  return {
    viewer,
    files,
    renderCount,
    reads: () => reads,
    clearReads: () => {
      reads = [];
    },
    doneCalls: () => doneCalls,
    text: () => viewer.render(80).join("\n"),
    lineWith: (needle: string) =>
      viewer.render(80).find((line) => line.includes(needle)) ?? "",
  };
}

describe("createAgentsViewerComponent", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lists agents newest-first, marking only the running one", () => {
    const view = openViewer();
    const rendered = view.text();
    expect(rendered).toContain("[run] alpha-agent (running)");
    expect(rendered.indexOf("alpha-agent")).toBeLessThan(
      rendered.indexOf("beta-agent"),
    );
    const betaLine = view.lineWith("beta-agent");
    expect(betaLine).toContain("(completed)");
    expect(betaLine).not.toContain("[run]");
    view.viewer.dispose?.();
  });

  it("opens the highlighted agent and shows its output file", () => {
    const view = openViewer();
    view.files.set(outputFile(alpha), "hello\n");
    view.viewer.handleInput?.(CR);
    const rendered = view.text();
    expect(rendered).toContain("alpha-agent — running");
    expect(rendered).toContain("hello");
    expect(rendered).toContain("esc back");
    view.viewer.dispose?.();
  });

  it("appends only new content on a poll that finds growth", () => {
    const view = openViewer();
    view.files.set(outputFile(alpha), "hello\n");
    view.viewer.handleInput?.(CR);
    const rendersBefore = view.renderCount();

    view.files.set(outputFile(alpha), "hello\nworld\n");
    vi.advanceTimersByTime(POLL_MS);

    const rendered = view.text();
    expect(rendered).toContain("world");
    expect(rendered.split("hello")).toHaveLength(2); // no duplication
    expect(view.renderCount()).toBeGreaterThan(rendersBefore);
    view.viewer.dispose?.();
  });

  it("does not re-render when a poll finds the file unchanged", () => {
    const view = openViewer();
    view.files.set(outputFile(alpha), "hello\n");
    view.viewer.handleInput?.(CR);
    const rendersBefore = view.renderCount();

    vi.advanceTimersByTime(POLL_MS * 3);

    expect(view.renderCount()).toBe(rendersBefore);
    view.viewer.dispose?.();
  });

  it("esc from the tail returns to the list and stops polling", () => {
    const view = openViewer();
    view.files.set(outputFile(alpha), "hello\n");
    view.viewer.handleInput?.(CR);

    view.viewer.handleInput?.(ESC);
    expect(view.text()).toContain("beta-agent");
    expect(view.text()).not.toContain("hello");
    expect(view.doneCalls()).toBe(0);

    view.clearReads();
    view.files.set(outputFile(alpha), "hello\nmore\n");
    vi.advanceTimersByTime(POLL_MS * 5);
    expect(view.reads()).toEqual([]);
    view.viewer.dispose?.();
  });

  it("esc from the list closes the viewer exactly once", () => {
    const view = openViewer();
    view.viewer.handleInput?.(ESC);
    view.viewer.handleInput?.(ESC);
    expect(view.doneCalls()).toBe(1);
  });

  it("ignores input arriving after the viewer closed or was disposed", () => {
    const closed = openViewer();
    closed.files.set(outputFile(alpha), "hello\n");
    closed.viewer.handleInput?.(ESC); // closes the viewer from the list
    closed.clearReads();
    closed.viewer.handleInput?.(CR); // a keystroke queued before it closed
    vi.advanceTimersByTime(POLL_MS * 5);
    expect(closed.reads()).toEqual([]);
    expect(closed.text()).toContain("beta-agent"); // still the list, no tail

    const disposed = openViewer();
    disposed.viewer.dispose?.();
    disposed.clearReads();
    disposed.viewer.handleInput?.(CR);
    vi.advanceTimersByTime(POLL_MS * 5);
    expect(disposed.reads()).toEqual([]);
  });

  it("dispose stops the tail polling", () => {
    const view = openViewer();
    view.files.set(outputFile(alpha), "hello\n");
    view.viewer.handleInput?.(CR);

    view.viewer.dispose?.();
    view.clearReads();
    vi.advanceTimersByTime(POLL_MS * 5);
    expect(view.reads()).toEqual([]);
  });

  it("opens the file of the agent actually highlighted, not the first", () => {
    const view = openViewer();
    view.files.set(outputFile(alpha), "from alpha\n");
    view.files.set(outputFile(beta), "from beta\n");
    view.viewer.handleInput?.(DOWN);
    view.viewer.handleInput?.(CR);

    const rendered = view.text();
    expect(rendered).toContain("beta-agent — completed");
    expect(rendered).toContain("from beta");
    expect(rendered).not.toContain("from alpha");
    view.viewer.dispose?.();
  });

  it("shows an empty state, ignores enter, and still closes on esc", () => {
    const view = openViewer([]);
    expect(view.text()).toContain("no subagents yet");
    view.viewer.handleInput?.(CR);
    expect(view.doneCalls()).toBe(0);
    expect(view.text()).toContain("no subagents yet");
    view.viewer.handleInput?.(ESC);
    expect(view.doneCalls()).toBe(1);
  });

  it("says so when the opened agent has produced no output yet", () => {
    const view = openViewer();
    view.viewer.handleInput?.(CR);
    expect(view.text()).toContain("(no output yet)");
    view.viewer.dispose?.();
  });

  it("windows a long tail to its last lines with a truncation notice", () => {
    const view = openViewer();
    const lines = Array.from({ length: 150 }, (_, i) => `line-${i}-end`);
    view.files.set(outputFile(alpha), `${lines.join("\n")}\n`);
    view.viewer.handleInput?.(CR);

    const rendered = view.text();
    expect(rendered).toContain("… earlier output truncated");
    expect(rendered).toContain("line-149-end");
    expect(rendered).not.toContain("line-0-end");
    view.viewer.dispose?.();
  });
});

describe("subagents extension entry", () => {
  it("registers exactly the agents command with a handler", () => {
    const registered: Array<{ name: string; handler: unknown }> = [];
    const pi = {
      registerCommand: (name: string, options: { handler: unknown }) => {
        registered.push({ name, handler: options.handler });
      },
    } as unknown as ExtensionAPI;

    subagentsExtension(pi);

    expect(registered).toHaveLength(1);
    expect(registered[0].name).toBe("agents");
    expect(typeof registered[0].handler).toBe("function");
  });

  it("rejects outside TUI mode, naming the actual mode", async () => {
    const handler = registeredHandler();
    // No `ui` and no `cwd`: reaching either before the guard would throw a
    // different error than the one asserted here.
    const ctx = { mode: "print" } as unknown as ExtensionCommandContext;
    await expect(handler("", ctx)).rejects.toThrow(
      '/agents requires TUI mode, but the current mode is "print"',
    );
  });

  it("shows the viewer in TUI mode and resolves when it closes", async () => {
    const handler = registeredHandler();
    const { tui } = makeTui();
    let shown: (Component & { dispose?(): void }) | null = null;
    const ctx = {
      mode: "tui",
      cwd: path.join(DIR, "no-such-project"),
      ui: {
        custom: async <T>(
          factory: (
            tui: TUI,
            theme: Theme,
            keybindings: unknown,
            done: (result: T) => void,
          ) => Component & { dispose?(): void },
        ): Promise<T> =>
          new Promise<T>((resolve) => {
            shown = factory(tui, theme, undefined, resolve);
          }),
      },
    } as unknown as ExtensionCommandContext;

    const pending = handler("", ctx);
    // A directory that never spawned anything lists as empty, not an error.
    const component = shown as unknown as Component & { dispose?(): void };
    expect(component.render(80).join("\n")).toContain("no subagents yet");
    component.handleInput?.(ESC);
    await expect(pending).resolves.toBeUndefined();
  });
});

function registeredHandler(): (
  args: string,
  ctx: ExtensionCommandContext,
) => Promise<void> {
  let captured:
    | ((args: string, ctx: ExtensionCommandContext) => Promise<void>)
    | null = null;
  const pi = {
    registerCommand: (
      _name: string,
      options: {
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      },
    ) => {
      captured = options.handler;
    },
  } as unknown as ExtensionAPI;
  subagentsExtension(pi);
  if (!captured) {
    throw new Error("the extension registered no command");
  }
  return captured;
}
