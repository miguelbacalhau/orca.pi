import { stripVTControlCharacters } from "node:util";
import {
  type ExtensionAPI,
  type ExtensionContext,
  initTheme,
  type KeybindingsManager,
  type SessionStartEvent,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type EditorComponent,
  type EditorTheme,
  type TUI,
  TUI_KEYBINDINGS,
  KeybindingsManager as TuiKeybindingsManager,
} from "@earendil-works/pi-tui";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { registerMode } from "../../../src/core/modal/api.ts";
// The substrate's wiring function, as a demo's `-e src/core/modal/index.ts`
// loads it: keys then reach the mode exactly as they do in pi.
import wireModal from "../../../src/core/modal/index.ts";
import { selectIn } from "../../../src/core/notifications/api.ts";
import { createAgentsMode } from "../../../src/modes/agents/mode.ts";
import {
  FakeSource,
  liveAgent,
  transcriptOf,
} from "../../session/agents/fixture.ts";

const ESC = "\x1b";
const TAB = "\t";
const SHIFT_TAB = `${ESC}[Z`;
const ENTER = "\r";
const CTRL_C = "\x03";
const CTRL_O = "\x0f";
const CTRL_U = "\x15";
const CTRL_D = "\x04";
const PAGE_UP = `${ESC}[5~`;
const PAGE_DOWN = `${ESC}[6~`;

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => text,
  style: (text: string) => text,
} as unknown as Theme;

beforeAll(() => {
  initTheme("dark");
});

beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[Symbol.for("orca.pi/modal-registry")];
  delete holder[Symbol.for("orca.pi/modal-previous-factory")];
});

afterEach(() => {
  vi.useRealTimers();
});

function keybindings(): KeybindingsManager {
  return new TuiKeybindingsManager({
    ...TUI_KEYBINDINGS,
    "app.interrupt": { defaultKeys: "escape", description: "Cancel or abort" },
    "app.clear": { defaultKeys: "ctrl+c", description: "Clear or exit" },
  }) as unknown as KeybindingsManager;
}

/**
 * The agents mode over `source`, registered beside the real modal substrate
 * and its editor, in a session `s1`. Width and height are the screen's.
 */
function mount(
  source: FakeSource,
  width = 160,
  height = 40,
  visited: () => FakeSource | undefined = () => undefined,
) {
  const mode = createAgentsMode(source, visited);
  registerMode(mode);
  let factory:
    | ((
        tui: TUI,
        theme: EditorTheme,
        kb: KeybindingsManager,
      ) => EditorComponent)
    | undefined;
  let start:
    | ((event: SessionStartEvent, ctx: ExtensionContext) => void)
    | undefined;
  wireModal({
    registerMarkdownTransformer: () => {},
    on: (event: string, handler: never) => {
      if (event === "session_start") start = handler;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    mode: "tui",
    cwd: "/r",
    // What a quit does first.
    abort: () => {},
    sessionManager: { getSessionId: () => "s1" },
    ui: {
      theme,
      notify: vi.fn(),
      getEditorComponent: () => undefined,
      setEditorComponent: (next: typeof factory) => {
        factory = next;
      },
    },
  } as unknown as ExtensionContext;
  start?.({ type: "session_start", reason: "startup" }, ctx);
  const requestRender = vi.fn();
  const tui = {
    requestRender,
    terminal: { rows: height + 10, columns: width, write: vi.fn() },
    getShowHardwareCursor: () => false,
    setShowHardwareCursor: vi.fn(),
    mode: "fullscreen",
    children: [],
    showOverlay: vi.fn(() => ({ hide: vi.fn(), setHidden: vi.fn() })),
  } as unknown as TUI;
  const identity = (text: string) => text;
  const editorTheme = {
    borderColor: identity,
    selectList: {
      selectedPrefix: identity,
      selectedText: identity,
      description: identity,
      scrollInfo: identity,
      noMatch: identity,
    },
  } as unknown as EditorTheme;
  const editor = factory?.(tui, editorTheme, keybindings());
  if (editor === undefined)
    throw new Error("the modal editor was not installed");
  const exit = vi.fn();
  (
    editor as unknown as { onAction(id: string, fn: () => void): void }
  ).onAction("app.exit", exit);
  /** Keys that come before the frame their predecessors asked for. */
  const fast = (...keys: string[]) => {
    for (const key of keys) editor.handleInput(key);
  };
  const screen = () =>
    (mode.renderScreen?.(width, height, theme) ?? []).map((line) =>
      stripVTControlCharacters(line),
    );
  const text = () => screen().join("\n");
  /** The mode the editor's box names, read off its frame. */
  const active = () =>
    /AGENTS/.test(editor.render(width).join("")) ? "agents" : "other";
  /** Keys of somebody who saw the screen: a frame is drawn before each. */
  const send = (...keys: string[]) => {
    for (const key of keys) {
      if (active() === "agents") screen();
      editor.handleInput(key);
    }
  };
  return {
    mode,
    editor,
    send,
    fast,
    screen,
    text,
    active,
    exit,
    requestRender,
  };
}

/** Pane titles in the frame, left to right, top to bottom. */
function paneNames(lines: string[]): string[] {
  return lines.flatMap((line) =>
    [...line.matchAll(/┌ \S+ (\w+) ·/g)].map((match) => match[1] ?? ""),
  );
}

describe("agents mode entry and empty states", () => {
  it("enters on a with no agents at all and says so", () => {
    const view = mount(new FakeSource());
    view.send("a");
    expect(view.active()).toBe("agents");
    expect(view.text()).toContain("(no subagents in this session)");
    view.send(ESC);
    expect(view.active()).toBe("other");
  });

  it("shows this session's running agents side by side", () => {
    const source = new FakeSource();
    source.agents = [
      liveAgent("plan"),
      liveAgent("review"),
      liveAgent("elsewhere", { sessionId: "s0" }),
    ];
    const view = mount(source);
    view.send("a");
    const lines = view.screen();
    expect(paneNames(lines)).toEqual(["plan", "review"]);
    expect(view.text()).toContain("plan says hello");
    expect(view.text()).toContain("review says hello");
    expect(view.text()).not.toContain("elsewhere");
    expect(source.leased()).toEqual(["plan", "review"]);
  });

  it("shows the agents of the objective the user is in, and the hub's again outside", () => {
    const hub = new FakeSource();
    hub.agents = [liveAgent("mine")];
    const objective = new FakeSource();
    let visited: FakeSource | undefined = objective;
    const view = mount(hub, 160, 40, () => visited);
    view.send("a");
    expect(view.text()).toContain(
      "(no subagents since this objective was opened)",
    );
    objective.agents = [liveAgent("theirs")];
    expect(paneNames(view.screen())).toEqual(["theirs"]);
    view.send(ESC);
    expect([objective.leased(), objective.listeners.size]).toEqual([[], 0]);
    visited = undefined;
    view.send("a");
    expect(paneNames(view.screen())).toEqual(["mine"]);
  });

  it("shows the hub's agents in a room for the one a notification opened there, and the room's again after", () => {
    const hub = new FakeSource();
    hub.agents = [liveAgent("mine", { status: "failed", endedAt: 1000 })];
    const objective = new FakeSource();
    objective.agents = [liveAgent("theirs")];
    const view = mount(hub, 160, 40, () => objective);
    selectIn("agents", "mine");
    view.send("a");
    expect(paneNames(view.screen())).toEqual(["mine"]);
    expect(hub.agents[0]?.acknowledged).toBe(true);
    // An ordinary visit is of the room's, as ever; so is one for an agent
    // the hub has not.
    view.send(ESC, ESC, ESC, ESC);
    view.send("a");
    expect(paneNames(view.screen())).toEqual(["theirs"]);
    view.send(ESC, ESC, ESC, ESC);
    selectIn("agents", "nobody");
    view.send("a");
    expect(paneNames(view.screen())).toEqual(["theirs"]);
  });

  it("takes no note of a failure whose pane has no room for its transcript", () => {
    const source = new FakeSource();
    source.agents = [liveAgent("lost", { status: "failed", endedAt: 1000 })];
    // Three rows: the borders of the pane and the keys.
    const view = mount(source, 80, 3);
    selectIn("agents", "lost");
    view.send("a");
    view.screen();
    expect(source.agents[0]?.acknowledged).toBeUndefined();
  });

  it("keeps the roster up with a notice when every agent is hidden", () => {
    const source = new FakeSource();
    source.agents = [liveAgent("plan")];
    const view = mount(source, 80, 30);
    view.send("a", "j", " ");
    const text = view.text();
    expect(text).toContain("(all agents hidden · space to show)");
    expect(text).toMatch(/○ plan/);
    expect(source.leased()).toEqual([]);
    // The roster is up now, and its cursor is where the keys go.
    view.send("j", " ");
    expect(paneNames(view.screen())).toEqual(["plan"]);
  });

  it("gives a failure a pane until it is dismissed, and lists settled agents", () => {
    const source = new FakeSource();
    source.agents = [
      liveAgent("repair", { status: "failed", endedAt: 1000 }),
      liveAgent("done", { status: "completed", endedAt: 1000 }),
      liveAgent("cancelled", {
        status: "aborted",
        abortReason: "owner",
        endedAt: 1000,
      }),
    ];
    const view = mount(source);
    view.send("a");
    expect(paneNames(view.screen())).toEqual(["repair"]);
    const text = view.text();
    expect(text).toMatch(/✕ repair/);
    expect(text).toMatch(/✓ done/);
    expect(text).toMatch(/■ cancelled/);
    view.send("j", "x");
    expect(source.dismissed).toEqual(["repair"]);
    expect(view.text()).toContain(
      "(no subagents running · enter on one to open it)",
    );
  });

  it("takes note of a failure once its transcript is before the user, and starts on the agent a notification opened", () => {
    const source = new FakeSource();
    source.agents = [
      liveAgent("repair", { status: "failed", endedAt: 1000 }),
      liveAgent("done", { status: "completed", endedAt: 1000 }),
      liveAgent("lost", { status: "failed", endedAt: 2000 }),
    ];
    const view = mount(source);
    // Nothing is drawn yet: nobody has seen either.
    expect(source.agents.some((agent) => agent.acknowledged)).toBe(false);
    selectIn("agents", "done");
    view.send("a");
    // The one that was asked for has a pane, and the focus.
    expect(paneNames(view.screen())).toEqual(["repair", "done", "lost"]);
    expect(
      source.agents.filter((a) => a.acknowledged).map((a) => a.id),
    ).toEqual(["repair", "lost"]);
    // One that is gone by then is asked for in vain, and the mode opens as ever.
    view.send(ESC, ESC, ESC, ESC);
    selectIn("agents", "nobody");
    view.send("a");
    expect(view.active()).toBe("agents");
  });

  it("opens a settled agent from the roster and keeps it until hidden", () => {
    const source = new FakeSource();
    source.agents = [liveAgent("done", { status: "completed", endedAt: 1000 })];
    const view = mount(source);
    view.send("a", "j", ENTER);
    expect(paneNames(view.screen())).toEqual(["done"]);
    expect(view.text()).toContain("done says hello");
    view.send(ESC, ESC);
    expect(paneNames(view.screen())).toEqual(["done"]);
    view.send("j", " ");
    expect(paneNames(view.screen())).toEqual([]);
    expect(source.leased()).toEqual([]);
  });
});

describe("agents mode visibility", () => {
  it("holds a focused agent's pane after it completes, until focus moves", () => {
    const source = new FakeSource();
    const plan = liveAgent("plan");
    source.agents = [plan, liveAgent("review")];
    const view = mount(source);
    view.send("a", TAB);
    plan.status = "completed";
    plan.endedAt = 5000;
    source.emit();
    expect(paneNames(view.screen())).toEqual(["plan", "review"]);
    expect(view.text()).toMatch(/✓ plan/);
    view.send(TAB);
    expect(paneNames(view.screen())).toEqual(["review"]);
    expect(view.text()).toMatch(/✓ plan/);
    expect(source.leased()).toEqual(["review"]);
  });

  it("starts a new agent shown, and remembers the hidden set across visits", () => {
    const source = new FakeSource();
    source.agents = [liveAgent("plan"), liveAgent("review")];
    const view = mount(source);
    view.send("a", "j", " ", ESC, ESC);
    expect(view.active()).toBe("other");
    source.agents.push(liveAgent("implement"));
    view.send("a");
    expect(paneNames(view.screen())).toEqual(["review", "implement"]);
    expect(view.text()).toMatch(/○ plan/);
  });

  it("forgets the hidden set on session start", () => {
    const source = new FakeSource();
    source.agents = [liveAgent("plan"), liveAgent("review")];
    const view = mount(source);
    view.send("a", "j", " ", ESC, ESC);
    view.mode.reset();
    view.send("a");
    expect(paneNames(view.screen())).toEqual(["plan", "review"]);
  });
});

describe("a key acts only on what a frame drew", () => {
  it("hides, zooms and dismisses no agent the cursor moved to since the last frame", () => {
    const source = new FakeSource();
    source.agents = [
      liveAgent("plan"),
      liveAgent("done", { status: "failed", endedAt: 1000 }),
    ];
    const view = mount(source);
    view.send("a", "j");
    expect(view.text()).toMatch(/● plan/);
    // The frame has the cursor on plan: these come before another one.
    view.fast("j", " ", "x", ENTER);
    expect(source.dismissed).toEqual([]);
    expect(paneNames(view.screen())).toEqual(["plan", "done"]);
    view.fast("x");
    expect(source.dismissed).toEqual(["done"]);
  });

  it("acts on no roster row while the roster is not on screen", () => {
    const source = new FakeSource();
    source.agents = [liveAgent("plan"), liveAgent("review")];
    // Two panes above each other, and no room for the roster beside them.
    const view = mount(source, 80, 30);
    view.send("a", "j", " ", "x", ENTER);
    expect(paneNames(view.screen())).toEqual(["plan", "review"]);
    expect(source.dismissed).toEqual([]);
  });
});

describe("agents mode layout", () => {
  it("falls back to a single pane, cycled with tab, when panes cannot fit", () => {
    const source = new FakeSource();
    source.agents = [liveAgent("plan"), liveAgent("review")];
    for (const [width, height] of [
      [49, 40],
      [160, 7],
    ] as const) {
      const view = mount(source, width, height);
      view.send("a");
      expect(paneNames(view.screen())).toEqual(["plan"]);
      view.send(TAB);
      expect(paneNames(view.screen())).toEqual(["review"]);
      view.send(SHIFT_TAB);
      expect(paneNames(view.screen())).toEqual(["plan"]);
      view.send(ESC, ESC);
      const holder = globalThis as Record<symbol, unknown>;
      delete holder[Symbol.for("orca.pi/modal-registry")];
      delete holder[Symbol.for("orca.pi/modal-previous-factory")];
    }
  });

  it("marks overflow in the roster and swaps a focused one into the last tile", () => {
    const source = new FakeSource();
    source.agents = ["a1", "a2", "a3", "a4"].map((id) => liveAgent(id));
    // Room for two panes beside the roster, one row high.
    const view = mount(source, 24 + 100, 12);
    view.send("a");
    expect(paneNames(view.screen())).toEqual(["a1", "a2"]);
    expect(view.text()).toContain("+2 not tiled");
    view.send(TAB, TAB, TAB);
    expect(paneNames(view.screen())).toEqual(["a1", "a3"]);
    expect(source.leased()).toEqual(["a1", "a3"]);
  });

  it("zooms with enter and unwinds zoom, then focus, then the mode with Escape", () => {
    const source = new FakeSource();
    source.agents = [liveAgent("plan"), liveAgent("review")];
    const view = mount(source);
    view.send("a", "j", "j", ENTER);
    expect(paneNames(view.screen())).toEqual(["review"]);
    view.send(ESC);
    expect(view.active()).toBe("agents");
    expect(paneNames(view.screen())).toEqual(["plan", "review"]);
    view.send(ESC);
    expect(view.active()).toBe("agents");
    view.send(ESC);
    expect(view.active()).toBe("other");
    expect(source.leased()).toEqual([]);
    expect(source.listeners.size).toBe(0);
  });

  it("toggles the roster with r", () => {
    const source = new FakeSource();
    source.agents = [liveAgent("plan")];
    const view = mount(source, 160, 20);
    view.send("a");
    expect(view.text()).toContain("┌ agents");
    view.send("r");
    expect(view.text()).not.toContain("┌ agents");
    view.send("r");
    expect(view.text()).toContain("┌ agents");
  });
});

describe("agents mode pane keys", () => {
  it("scrolls the focused pane by half a page and follows again with G", () => {
    const source = new FakeSource();
    const labels = Array.from({ length: 60 }, (_, i) => `line ${i}`);
    source.agents = [liveAgent("plan", { transcript: transcriptOf(labels) })];
    const view = mount(source, 160, 20);
    view.send("a");
    expect(view.text()).toContain("line 59");
    view.send(TAB, CTRL_U, CTRL_U);
    expect(view.text()).not.toContain("line 59");
    expect(view.text()).toContain("scrolled");
    view.send(CTRL_D);
    view.send("G");
    expect(view.text()).toContain("line 59");
    expect(view.text()).not.toContain("scrolled");
  });

  /** Agents whose logs are longer than any screen here. */
  const long = (...ids: string[]) =>
    ids.map((id) =>
      liveAgent(id, {
        transcript: transcriptOf(
          Array.from({ length: 60 }, (_, i) => `${id} line ${i}.`),
        ),
      }),
    );
  /** The numbers of an agent's lines on screen, first and last. */
  const seen = (text: string, id: string) => {
    const lines = [...text.matchAll(new RegExp(`${id} line (\\d+)\\.`, "g"))];
    return [Number(lines[0]?.[1]), Number(lines.at(-1)?.[1])];
  };

  it("scrolls the one pane that fills the screen with j/k and the pages, and tab goes to the next agent", () => {
    const source = new FakeSource();
    source.agents = long("plan", "review");
    const view = mount(source, 160, 21);
    view.send("a");
    view.screen();
    view.send(TAB, ENTER);
    const [first = 0, last] = seen(view.text(), "plan");
    expect(last).toBe(59);
    // A reply takes two rows.
    view.send("k", "k", `${ESC}[A`, `${ESC}[A`);
    expect(seen(view.text(), "plan")[0]).toBe(first - 2);
    expect(view.text()).toContain("scrolled");
    view.send("j", "j");
    expect(seen(view.text(), "plan")[0]).toBe(first - 1);
    view.send("g");
    expect(seen(view.text(), "plan")[0]).toBe(0);
    view.send(PAGE_DOWN);
    const [paged = 0] = seen(view.text(), "plan");
    expect(paged).toBeGreaterThan(5);
    view.send(PAGE_UP);
    expect(seen(view.text(), "plan")[0]).toBe(0);
    view.send(TAB);
    expect(paneNames(view.screen())).toEqual(["review"]);
    expect(view.text()).not.toContain("scrolled");
  });

  it("keeps j and k on the roster while tiled, and focuses the first pane for a scroll key", () => {
    const source = new FakeSource();
    source.agents = long("plan", "review");
    const view = mount(source, 160, 21);
    view.send("a");
    view.screen();
    view.send("j", "k");
    expect(view.text()).not.toContain("scrolled");
    view.send(PAGE_UP);
    expect(view.text()).toMatch(/plan · scrolled/);
    expect(view.text()).not.toMatch(/review · scrolled/);
    view.send(ENTER, ENTER, "G", TAB, CTRL_U);
    expect(view.text()).toMatch(/review · scrolled/);
  });

  it("lets a pinned roster take j and k where one pane is all that fits", () => {
    const source = new FakeSource();
    source.agents = [
      ...long("plan"),
      liveAgent("done", { status: "completed", endedAt: 1000 }),
    ];
    const view = mount(source, 60, 21);
    view.send("a");
    view.screen();
    view.send("k");
    expect(view.text()).toContain("scrolled");
    view.send("r");
    view.screen();
    view.send("j", "j", ENTER);
    expect(paneNames(view.screen())).toEqual(["done"]);
  });

  it("scrolls the pane under the pointer with the wheel, wherever the focus is", () => {
    const source = new FakeSource();
    source.agents = long("plan", "review", "implement");
    // Two columns of 50 beside the roster, two rows.
    const view = mount(source, 124, 21);
    const wheel = (x: number, y: number, rows = -4) =>
      view.mode.scroller?.()?.({ rows }, { x, y });
    const scrolled = () =>
      [...view.text().matchAll(/(\w+) · scrolled/g)].map((match) => match[1]);
    view.send("a", TAB);
    view.screen();
    wheel(3, 3);
    expect(scrolled()).toEqual([]);
    wheel(24 + 50, 9);
    expect(scrolled()).toEqual(["review"]);
    wheel(24, 10);
    expect(scrolled()).toEqual(["review", "implement"]);
    // Where no pane is, and on the row of the keys.
    wheel(24 + 50, 10);
    wheel(24, 20);
    expect(scrolled()).toEqual(["review", "implement"]);
    wheel(24, 10, 4);
    expect(scrolled()).toEqual(["review"]);
  });

  it("says its keys on the last row, whole ones only", () => {
    const source = new FakeSource();
    source.agents = long("plan", "review");
    const list = "ctrl+u/d pgup/dn g/G scroll · j/k list · tab pane";
    const pane = "j/k ctrl+u/d pgup/dn g/G scroll · tab next · ctrl+o tools";
    for (const [width, tiledKeys, paneKeys] of [
      [
        160,
        `${list} · ctrl+o tools · t think · enter zoom · space hide · x dismiss · r roster`,
        `${pane} · t think · esc back`,
      ],
      [80, `${list} · ctrl+o tools · t think`, `${pane} · t think · esc back`],
      [60, list, pane],
    ] as const) {
      const view = mount(source, width, 21);
      view.send("a");
      const tiled = view.screen();
      expect(tiled).toHaveLength(21);
      expect(tiled.at(-1)).toBe(` ${tiledKeys}`);
      view.send(ENTER);
      const zoomed = view.screen();
      expect(zoomed).toHaveLength(21);
      expect(zoomed.at(-1)).toBe(` ${paneKeys}`);
      view.send(ESC, ESC, ESC);
      const holder = globalThis as Record<symbol, unknown>;
      delete holder[Symbol.for("orca.pi/modal-registry")];
      delete holder[Symbol.for("orca.pi/modal-previous-factory")];
    }
  });

  it("expands tools and shows thinking in every pane", () => {
    const source = new FakeSource();
    const plan = liveAgent("plan");
    const entry = plan.transcript.entries[0];
    if (entry?.kind === "assistant")
      entry.message.content.unshift({
        type: "thinking",
        thinking: "deep thought",
      });
    source.agents = [plan];
    const view = mount(source);
    view.send("a");
    expect(view.text()).not.toContain("deep thought");
    view.send("t");
    expect(view.text()).toContain("deep thought");
    view.send(CTRL_O);
    expect(view.requestRender).toHaveBeenCalled();
  });

  it("leaves ctrl-c to the editor, so clearing and quitting stay reachable", () => {
    const view = mount(new FakeSource());
    view.editor.setText("draft");
    view.send("a", CTRL_C);
    expect(view.editor.getText()).toBe("");
    expect(view.exit).not.toHaveBeenCalled();
    view.send(CTRL_C);
    expect(view.exit).toHaveBeenCalledOnce();
  });

  it("redraws when the source says an agent changed", () => {
    const source = new FakeSource();
    const view = mount(source);
    view.send("a");
    view.requestRender.mockClear();
    source.agents.push(liveAgent("plan"));
    source.emit();
    expect(view.requestRender).toHaveBeenCalled();
    expect(paneNames(view.screen())).toEqual(["plan"]);
  });
});
