import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeContext } from "../../../src/core/modal/api.ts";
import {
  createOrcaMode,
  type OrcaModeHost,
  type OrcaPanel,
  orcaModeHost,
  type RunState,
  readPanel,
  readTail,
} from "../../../src/modes/orca/mode.ts";
import { createConventionalRepo, exec } from "../../core/worktree/fixture.ts";
import { agents, NOW, panel, RUN_ID, runList, state } from "./fixture.ts";

const theme = {
  fg: (_: string, text: string) => text,
  bg: (_role: string, text: string) => text,
} as unknown as Theme;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
function deferred() {
  let resolve!: (panel: OrcaPanel) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<OrcaPanel>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
function setup(initial: OrcaPanel = panel()) {
  const dispatch = vi.fn();
  const readPanel = vi.fn(async (_ctx: ExtensionContext) => initial);
  const listAgents = vi.fn((_dir: string) => agents());
  const readTail = vi.fn(async (_file: string, _lines: number) => [
    "line one",
    "line two",
  ]);
  const listeners = new Set<(states: RunState[]) => void>();
  const subscribe = vi.fn((listener: (states: RunState[]) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  let host: OrcaModeHost = {
    dispatch,
    readPanel,
    listAgents,
    readTail,
    subscribe,
  };
  const def = createOrcaMode(() => host);
  const notify = vi.fn();
  const mode: ModeContext = {
    ctx: { cwd: "/r", ui: { notify } } as unknown as ExtensionContext,
    switchTo: vi.fn(() => def.onExit?.(mode)),
    passthrough: vi.fn(),
    requestRender: vi.fn(),
    submit: vi.fn(),
    autocomplete: undefined,
  };
  const send = (key: string) => def.handleInput(key, mode);
  /** The screen at 100×40, its blank fill rows trimmed away. */
  const render = () =>
    def.renderScreen?.(100, 40, theme).join("\n").trimEnd() ?? "";
  const enter = async () => {
    def.onEnter?.(mode);
    await flush();
  };
  const publish = (states: RunState[]) => {
    for (const listener of listeners) listener(states);
  };
  return {
    def,
    mode,
    send,
    render,
    enter,
    publish,
    listeners,
    dispatch,
    readPanel,
    listAgents,
    readTail,
    subscribe,
    notify,
    replaceHost: () => {
      host = { dispatch, readPanel, listAgents, readTail, subscribe };
    },
  };
}
const implementFile = `/r/.orca/pi/runs/${RUN_ID}/agents/20260901-100000-implement-abc123.txt`;
const planFile = `/r/.orca/pi/runs/${RUN_ID}/agents/20260901-095000-plan-def456.txt`;

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/orca-host")
  ];
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("orca cursor and screens", () => {
  it("opens on the run without a cursor, subscribed to the store", async () => {
    const t = setup();
    expect(t.def.entryKey).toBe("o");
    await t.enter();
    const drawn = t.render();
    expect(drawn).toContain("Two files");
    expect(drawn).toContain("Work items");
    expect(drawn).toContain("Agents");
    expect(drawn).toContain("running    3m12s");
    expect(drawn).not.toContain("›");
    expect(t.readPanel).toHaveBeenCalledExactlyOnceWith(t.mode.ctx);
    expect(t.subscribe).toHaveBeenCalledOnce();
    for (const key of ["\r", "x", "q", "z", "d"]) t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
  });

  it("moves the agent cursor with j/k and arrows, i focuses items, Escape clears then leaves", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    expect(t.render()).toContain("› implement");
    t.send("j");
    expect(t.render()).toContain("› plan");
    t.send("j");
    expect(t.render()).toContain("› implement");
    t.send("\x1b[A");
    expect(t.render()).toContain("› plan");
    t.send("\x1b[B");
    expect(t.render()).toContain("› implement");
    t.send("i");
    expect(t.render()).toContain("› W1");
    expect(t.render()).not.toContain("› implement");
    t.send("j");
    expect(t.render()).toContain("› W2");
    t.send("k");
    expect(t.render()).toContain("› W1");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).not.toContain("›");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
    // The agent selection was kept behind the items focus; i returns to W1.
    t.send("i");
    expect(t.render()).toContain("› W1");
  });

  it("opens the transcript on Enter and pops it on Escape", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    t.send("\r");
    expect(t.def.screens.depth).toBe(2);
    expect(t.render()).toContain("Transcript · implement");
    expect(t.render()).toContain("loading…");
    expect(t.render()).not.toContain("Work items");
    await flush();
    expect(t.render()).toContain("line one");
    // The tail is read as tall as the last frame, 40 rows here.
    expect(t.readTail).toHaveBeenCalledExactlyOnceWith(implementFile, 40);
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Agents");
    expect(t.render()).toContain("› implement");
    // The next Escape clears the cursor on the overview, the one after leaves.
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).not.toContain("›");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
  });

  it("reads the tail as tall as the last transcript frame", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    t.send("\r");
    t.def.renderScreen?.(100, 12, theme);
    await flush();
    t.send("j");
    await flush();
    expect(t.readTail).toHaveBeenLastCalledWith(planFile, 12);
  });

  it("j/k in the transcript move the agent, and the transcript follows", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    t.send("\r");
    await flush();
    t.send("j");
    expect(t.render()).toContain("Transcript · plan");
    expect(t.render()).toContain("loading…");
    await flush();
    expect(t.readTail).toHaveBeenLastCalledWith(planFile, 40);
    expect(t.render()).toContain("line one");
    t.send("\x1b[A");
    expect(t.render()).toContain("Transcript · implement");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).toContain("› implement");
  });

  it("opens the events on e and pops them on Escape", async () => {
    const t = setup();
    await t.enter();
    t.send("e");
    expect(t.def.screens.depth).toBe(2);
    expect(t.render()).toContain("Events");
    expect(t.render()).toContain("W1/implement in w1");
    expect(t.render()).not.toContain("Agents");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).toContain("Agents");
    expect(t.render()).not.toContain("Events");
    // Without a run there are no events to open.
    const list = setup(runList());
    await list.enter();
    list.send("e");
    expect(list.def.screens.depth).toBe(1);
  });

  it("does nothing on j/k in the events screen, which has no cursor", async () => {
    const t = setup();
    await t.enter();
    t.send("e");
    t.send("j");
    t.send("k");
    t.send("\r");
    expect(t.render()).not.toContain("›");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.def.onEscape?.(t.mode)).toBe(false);
  });

  it("starts every visit on the overview, whatever was open", async () => {
    const t = setup();
    await t.enter();
    t.send("e");
    t.def.onExit?.(t.mode);
    await t.enter();
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Agents");
    t.send("j");
    t.send("\r");
    expect(t.render()).toContain("Transcript");
    t.def.onExit?.(t.mode);
    await t.enter();
    expect(t.render()).toContain("Agents");
    expect(t.render()).not.toContain("›");
  });

  it("drops a tail that lands for an agent the cursor has left and reads the new one", async () => {
    const t = setup();
    await t.enter();
    const release: Array<(lines: string[]) => void> = [];
    t.readTail.mockImplementation(
      () =>
        new Promise((resolve) => {
          release.push(resolve);
        }),
    );
    t.send("j");
    t.send("\r");
    t.send("j");
    expect(t.readTail).toHaveBeenCalledTimes(1);
    release[0]?.(["implement output"]);
    await flush();
    expect(t.render()).not.toContain("implement output");
    expect(t.readTail).toHaveBeenCalledTimes(2);
    expect(t.readTail).toHaveBeenLastCalledWith(planFile, 40);
    release[1]?.(["plan output"]);
    await flush();
    expect(t.render()).toContain("plan output");
  });
});

describe("actions", () => {
  it("opens the selected agent's transcript on Enter", async () => {
    const t = setup();
    await t.enter();
    t.send("\r");
    expect(t.render()).toContain("Agents");
    t.send("j");
    t.send("j");
    t.send("\r");
    expect(t.render()).toContain("Transcript · plan");
    await flush();
    expect(t.readTail).toHaveBeenCalledExactlyOnceWith(planFile, 40);
    expect(t.render()).toContain("line one");
    expect(t.dispatch).not.toHaveBeenCalled();
  });

  it("switches to the selected item's worktree on Enter, when it has one", async () => {
    const t = setup();
    await t.enter();
    t.send("i");
    t.send("\r");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(
      "/worktree switch orca-two-files-W1",
    );
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    await t.enter();
    t.send("i");
    t.send("j");
    t.send("\r");
    expect(t.dispatch).toHaveBeenCalledTimes(1);
    expect(t.mode.switchTo).toHaveBeenCalledTimes(1);
  });

  it("selects the highlighted run on Enter in the empty state", async () => {
    const t = setup(runList());
    await t.enter();
    t.send("j");
    t.send("\r");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(
      "/orca list other-run-0000000000ab",
    );
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    const empty = setup({ runs: [] });
    await empty.enter();
    empty.send("\r");
    expect(empty.dispatch).not.toHaveBeenCalled();
  });

  it("opens the picker with l and the config with c anywhere, and archives with a only on a run", async () => {
    const t = setup();
    await t.enter();
    t.send("l");
    expect(t.dispatch).toHaveBeenLastCalledWith("/orca list");
    await t.enter();
    t.send("a");
    expect(t.dispatch).toHaveBeenLastCalledWith("/orca archive");
    await t.enter();
    t.send("c");
    expect(t.dispatch).toHaveBeenLastCalledWith("/orca config");
    expect(t.mode.switchTo).toHaveBeenCalledTimes(3);
    const list = setup(runList());
    await list.enter();
    list.send("a");
    expect(list.dispatch).not.toHaveBeenCalled();
    list.send("l");
    expect(list.dispatch).toHaveBeenLastCalledWith("/orca list");
    await list.enter();
    list.send("c");
    expect(list.dispatch).toHaveBeenLastCalledWith("/orca config");
    expect(list.dispatch).toHaveBeenCalledTimes(2);
  });

  it("ignores Enter while loading", async () => {
    const t = setup();
    const pending = deferred();
    t.readPanel.mockReturnValueOnce(pending.promise);
    t.def.onEnter?.(t.mode);
    t.send("\r");
    t.send("i");
    t.send("\r");
    expect(t.dispatch).not.toHaveBeenCalled();
    pending.resolve(panel());
    await flush();
    expect(t.render()).toContain("Two files");
  });
});

describe("live updates", () => {
  it("follows the run's publishes and keeps the last state when one omits it", async () => {
    const t = setup();
    await t.enter();
    t.listAgents.mockClear();
    t.publish([state({ phase: "Verification" })]);
    expect(t.render()).toContain("Verification");
    expect(t.listAgents).toHaveBeenCalledExactlyOnceWith(
      `/r/.orca/pi/runs/${RUN_ID}/agents`,
    );
    t.publish([state({ id: "other-run-0000000000ab", phase: "Setup" })]);
    expect(t.render()).toContain("Verification");
    expect(t.render()).not.toContain("Setup");
    t.publish([state({ status: "owned-or-uncertain" })]);
    expect(t.render()).toContain("stale      3m12s");
    expect(t.render()).toContain("unobserved");
  });

  it("clears a vanished agent selection and pops its transcript", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    t.send("\r");
    await flush();
    expect(t.render()).toContain("Transcript");
    t.listAgents.mockReturnValue([]);
    t.publish([state()]);
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Agents");
    expect(t.render()).toContain("(no agents yet)");
    expect(t.render()).not.toContain("›");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
  });

  it("re-reads the tail on a publish while the transcript is up, one read at a time", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    t.send("\r");
    await flush();
    expect(t.readTail).toHaveBeenCalledTimes(1);
    t.publish([state()]);
    t.publish([state()]);
    expect(t.readTail).toHaveBeenCalledTimes(2);
    await flush();
    t.def.onEscape?.(t.mode);
    t.publish([state()]);
    expect(t.readTail).toHaveBeenCalledTimes(2);
  });

  it("clears a vanished item selection without moving it", async () => {
    const t = setup();
    await t.enter();
    t.send("i");
    t.send("j");
    expect(t.render()).toContain("› W2");
    t.publish([state({ items: [state().items[0] as RunState["items"][0]] })]);
    expect(t.render()).not.toContain("›");
    t.send("i");
    expect(t.render()).toContain("› W1");
  });

  it("r reads again and replaces the subscription", async () => {
    const t = setup();
    await t.enter();
    t.send("r");
    expect(t.render()).toBe("loading…");
    await flush();
    expect(t.readPanel).toHaveBeenCalledTimes(2);
    expect(t.subscribe).toHaveBeenCalledTimes(2);
    expect(t.listeners.size).toBe(1);
    t.def.onExit?.(t.mode);
    expect(t.listeners.size).toBe(0);
  });
});

describe("empty state and lifecycle", () => {
  it("lists the runs with the cursor on the first, wrapping with j/k", async () => {
    const t = setup(runList());
    await t.enter();
    expect(t.render()).toContain("Orca runs");
    expect(t.render()).toContain("› Two files");
    t.send("j");
    expect(t.render()).toContain("› Other run");
    t.send("j");
    expect(t.render()).toContain("› Two files");
    t.send("k");
    expect(t.render()).toContain("› Other run");
    expect(t.subscribe).not.toHaveBeenCalled();
    expect(t.def.onEscape?.(t.mode)).toBe(false);
    // Neither items nor events exist without a run: the keys do nothing.
    t.send("i");
    t.send("e");
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("› Other run");
  });

  it("says so when there are no runs at all", async () => {
    const t = setup({ runs: [] });
    await t.enter();
    expect(t.render()).toContain("No runs.");
    t.send("j");
    expect(t.render()).not.toContain("›");
  });

  it("reports a current failure and leaves the mode", async () => {
    const t = setup();
    t.readPanel.mockRejectedValue(new Error("boom"));
    await t.enter();
    expect(t.notify).toHaveBeenCalledWith("Error: boom", "error");
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    expect(t.dispatch).not.toHaveBeenCalled();
  });

  it("offers the conversion in a conventional checkout and dispatches nothing outside a repository", async () => {
    const convertible = setup({ runs: [], convertible: true });
    await convertible.enter();
    expect(convertible.dispatch).toHaveBeenCalledExactlyOnceWith(
      "/worktree init",
    );
    expect(convertible.mode.switchTo).toHaveBeenCalledExactlyOnceWith("normal");
    expect(convertible.notify).not.toHaveBeenCalled();
    expect(convertible.subscribe).not.toHaveBeenCalled();
    expect(convertible.render()).toBe("loading…");

    const outside = setup();
    outside.readPanel.mockRejectedValue(
      new Error("not inside a git repository"),
    );
    await outside.enter();
    expect(outside.dispatch).not.toHaveBeenCalled();
    expect(outside.notify).toHaveBeenCalledWith(
      "Error: not inside a git repository",
      "error",
    );
    expect(outside.mode.switchTo).toHaveBeenCalledExactlyOnceWith("normal");
  });

  for (const event of ["refresh", "exit", "reentry", "session"] as const) {
    it.each(["success", "failure"])(
      `ignores stale %s after ${event}`,
      async (outcome) => {
        const t = setup();
        const old = deferred();
        t.readPanel.mockReturnValueOnce(old.promise);
        t.def.onEnter?.(t.mode);
        if (event === "refresh") {
          t.send("r");
          await flush();
        }
        if (event === "exit" || event === "reentry") t.def.onExit?.(t.mode);
        if (event === "session") {
          t.def.reset();
          t.replaceHost();
        }
        if (event === "reentry" || event === "session") await t.enter();
        const before = t.render();
        const subscriptions = t.subscribe.mock.calls.length;
        if (outcome === "success") old.resolve(panel({ worktree: "/stale" }));
        else old.reject(new Error("stale failure"));
        await flush();
        expect(t.render()).toBe(before);
        expect(t.subscribe).toHaveBeenCalledTimes(subscriptions);
        expect(t.notify).not.toHaveBeenCalled();
        expect(t.mode.switchTo).not.toHaveBeenCalled();
      },
    );
  }

  it("ignores a publish from a subscription the session replaced", async () => {
    const t = setup();
    await t.enter();
    const before = t.render();
    t.def.reset();
    t.replaceHost();
    t.publish([state({ phase: "Verification" })]);
    expect(t.render()).toBe("loading…");
    expect(before).toContain("Implementation");
  });

  it("throws when no host is installed", () => {
    expect(() => orcaModeHost()).toThrow(/not installed/);
  });
});

describe("readTail", () => {
  let dir = "";
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-tail-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("returns the last lines of a file, an empty tail for a missing one", async () => {
    const file = path.join(dir, "agent.txt");
    fs.writeFileSync(file, "one\ntwo\nthree\nfour\n");
    expect(await readTail(file, 3)).toEqual(["two", "three", "four"]);
    expect(await readTail(file, 10)).toEqual(["one", "two", "three", "four"]);
    expect(await readTail(path.join(dir, "missing.txt"), 3)).toEqual([]);
  });

  it("reads only the end of a large transcript and drops its partial first line", async () => {
    const file = path.join(dir, "large.txt");
    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i}`);
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
    expect(await readTail(file, 2)).toEqual(["line 4998", "line 4999"]);
    const tail = await readTail(file, 5000);
    expect(tail.length).toBeLessThan(5000);
    expect(tail[0]).toMatch(/^line \d+$/);
  });
});

describe("readPanel outside the layout", () => {
  const pi = exec as unknown as ExtensionAPI;
  const ctxFor = (cwd: string) => ({ cwd }) as ExtensionContext;

  it("reads a conventional checkout as convertible", async () => {
    const repo = createConventionalRepo();
    try {
      expect(await readPanel(pi, ctxFor(repo.root))).toEqual({
        runs: [],
        convertible: true,
      });
    } finally {
      repo.cleanup();
    }
  });

  it("throws the reason outside a repository", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-nogit-"));
    try {
      await expect(readPanel(pi, ctxFor(dir))).rejects.toThrow(
        "not inside a git repository",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
