import type {
  ExtensionContext,
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type EditorTheme,
  type OverlayHandle,
  type OverlayOptions,
  type TUI,
  TUI_KEYBINDINGS,
  KeybindingsManager as TuiKeybindingsManager,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInsertMode,
  modalEditorFactory,
} from "../../../src/core/modal/editor.ts";
import {
  confirm,
  createPickMode,
  endQuestions,
  input,
  pick,
  pickAvailable,
  pickPending,
  questionsEnded,
  runCommand,
  tell,
  withdrawQuestions,
} from "../../../src/core/modal/pick.ts";
import { registerMode } from "../../../src/core/modal/registry.ts";

const ESC = "\x1b";
const ENTER = "\r";
const TAB = "\t";

beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[Symbol.for("orca.pi/modal-registry")];
  delete holder[Symbol.for("orca.pi/modal-picks")];
  registerMode(createInsertMode());
  registerMode(createPickMode());
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => void vi.useRealTimers());

/** A modal editor on a stub TUI; `menu()` renders the choice rows of the input. */
function setup() {
  const overlays: { component: Component; options?: OverlayOptions }[] = [];
  const tui = {
    requestRender: vi.fn(),
    terminal: { rows: 30, columns: 80, write: vi.fn() },
    getShowHardwareCursor: () => false,
    setShowHardwareCursor: vi.fn(),
    mode: "regular",
    children: [],
    showOverlay: vi.fn((component: Component, options?: OverlayOptions) => {
      const entry = { component, options };
      overlays.push(entry);
      return {
        hide: () => overlays.splice(overlays.indexOf(entry), 1),
        setHidden: vi.fn(),
      } as unknown as OverlayHandle;
    }),
  } as unknown as TUI;
  const identity = (text: string) => text;
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: identity,
    inverse: identity,
    style: identity,
  } as unknown as Theme;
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
  const keybindings = new TuiKeybindingsManager({
    ...TUI_KEYBINDINGS,
    "app.interrupt": { defaultKeys: "escape", description: "Cancel" },
  }) as unknown as KeybindingsManager;
  const ui = {
    theme,
    notify: vi.fn(),
    select: vi.fn(async () => "fallback"),
    confirm: vi.fn(async () => true),
  };
  const ctx = { ui } as unknown as ExtensionContext;
  const factory = modalEditorFactory(ctx, undefined);
  const create = () => factory(tui, editorTheme, keybindings);
  const editor = create();
  const send = (...keys: string[]) => {
    for (const key of keys) editor.handleInput(key);
  };
  /** The same once the user has read what is asked. */
  const answer = (...keys: string[]) => {
    vi.setSystemTime(Date.now() + 1000);
    send(...keys);
  };
  // The choices are rows of the input itself, never an overlay.
  const menu = () => {
    const frame = editor.render(80);
    if (!frame.some((row) => row.includes("PICK"))) return "";
    expect(overlays).toEqual([]);
    return frame.filter((row) => /│ +(→ | {2})\S/.test(row)).join("\n");
  };
  return { ctx, ui, editor, factory, create, send, answer, menu };
}

const choices = [
  { label: "Install", description: "write .orca/setup" },
  { label: "Decline" },
];

describe("pick mode", () => {
  it.each<[string, string[], string]>([
    ["characters", ["o", "e"], "doe"],
    ["the keys of a completion", [TAB, "\x1b[B", "\x1b[A"], "d"],
    ["Enter and what comes after it", [ENTER, "j", TAB, ENTER], ""],
    ["Esc and what comes after it", [ESC, "j", TAB, ENTER], "d"],
    ["Ctrl+C", ["\x03", "j", TAB, ENTER], ""],
  ])(
    "takes no key before the user paused: %s goes on where it was typed",
    async (_, keys, draft) => {
      const h = setup();
      const settled = vi.fn();
      h.editor.onSubmit = vi.fn();
      h.send("i", "d");
      const result = pick(h.ctx, { title: "Unexpected question", choices });
      void result.then(settled);
      // However long they go on: each key says that they still type.
      for (const key of keys) {
        vi.setSystemTime(Date.now() + 300);
        h.send(key);
      }
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      expect(h.menu()).toContain("→ Install");
      h.answer(TAB, ENTER);
      await expect(result).resolves.toBe("Decline");
      if (keys[0] === "\x03") return;
      expect(h.editor.getText()).toBe(draft);
    },
  );
  it("swallows them where nothing was being typed", async () => {
    const h = setup();
    const result = pick(h.ctx, { title: "Build it?", choices });
    h.send(TAB, ENTER, ESC, "\x03");
    expect(h.menu()).toContain("→ Install");
    h.answer(ENTER);
    await expect(result).resolves.toBe("Install");
    expect(h.editor.getText()).toBe("");
  });
  it("starts the pause anew when a dialog of Pi's that hid it is gone", async () => {
    const h = setup();
    const editor = h.editor as unknown as { focused: boolean };
    editor.focused = true;
    void pick(h.ctx, { title: "Under it", choices });
    editor.focused = false;
    vi.setSystemTime(Date.now() + 5000);
    editor.focused = true;
    h.send(TAB);
    expect(h.menu()).toContain("→ Install");
  });
  it("holds the input with the question, shows the choices, and returns to the mode it left", async () => {
    const h = setup();
    h.send("i", "d", "r", "a", "f", "t");
    const answer = pick(h.ctx, { title: "Install provisioning?", choices });
    const frame = h.editor.render(80).join("\n");
    expect(frame).toContain("PICK");
    expect(frame).toContain("Install provisioning?");
    expect(frame).toContain("enter pick · esc cancel");
    expect(h.menu()).toContain("→ Install");
    expect(h.menu()).toContain("write .orca/setup");
    // What was still being typed goes on into the draft.
    h.send("y");
    h.answer(TAB);
    // From here typing reaches neither the draft nor the choice.
    h.send("x");
    expect(h.menu()).toContain("→ Decline");
    h.send(ENTER);
    await expect(answer).resolves.toBe("Decline");
    expect(h.editor.render(80).join("\n")).toContain("INSERT");
    expect(h.editor.getText()).toBe("drafty");
    expect(h.menu()).toBe("");
  });

  it("waits until a line half typed in another mode is done", async () => {
    const h = setup();
    registerMode({
      name: "line",
      textInput: true,
      entryKey: ":",
      handleInput() {},
    });
    h.send(":", "a");
    const answer = pick(h.ctx, { title: "Which?", choices });
    expect(h.menu()).toBe("");
    h.send(ESC);
    await Promise.resolve();
    expect(h.menu()).toContain("→ Install");
    // Nor is the next key of the line an answer.
    h.send(ENTER);
    expect(h.menu()).toContain("→ Install");
    h.answer(TAB, ENTER);
    await expect(answer).resolves.toBe("Decline");
  });

  it("lists the choices in the input under the question, the chat left uncovered", () => {
    const h = setup();
    void pick(h.ctx, { title: "Install provisioning?", choices });
    const frame = h.editor.render(80);
    const question = frame.findIndex((row) =>
      row.includes("Install provisioning?"),
    );
    const install = frame.findIndex((row) => row.includes("→ Install"));
    expect(question).toBeGreaterThan(0);
    expect(install).toBeGreaterThan(question);
    expect(frame[install]).toMatch(/→ Install {2}write \.orca\/setup/);
    expect(frame[install + 1]).toContain("  Decline");
    expect(frame[install + 2]?.trimEnd().endsWith("╯")).toBe(true);
    expect(h.menu()).toContain("→ Install");
  });

  it("starts on the initial choice, wraps with j/k, and shows its message", async () => {
    const h = setup();
    const answer = pick(h.ctx, {
      title: "Commit",
      message: "feat: one\n\nbody line",
      choices,
      initial: 1,
    });
    const frame = h.editor.render(80).join("\n");
    expect(frame).toContain("feat: one");
    expect(frame).toContain("body line");
    h.answer("j");
    expect(h.menu()).toContain("→ Install");
    h.send("k", "k", ENTER);
    await expect(answer).resolves.toBe("Install");
    expect(h.editor.render(80).join("\n")).toContain("NORMAL");
  });

  it("cancels on Esc, Ctrl+C, or abort", async () => {
    const h = setup();
    const escaped = pick(h.ctx, { title: "A", choices });
    h.answer(ESC);
    await expect(escaped).resolves.toBeUndefined();
    const interrupted = pick(h.ctx, { title: "B", choices });
    h.answer("\x03");
    await expect(interrupted).resolves.toBeUndefined();
    const abort = new AbortController();
    const aborted = pick(h.ctx, { title: "C", choices, signal: abort.signal });
    abort.abort();
    await expect(aborted).resolves.toBeUndefined();
    expect(h.editor.render(80).join("\n")).toContain("NORMAL");
    await expect(
      pick(h.ctx, { title: "D", choices, signal: abort.signal }),
    ).resolves.toBeUndefined();
  });

  it("queues picks oldest first and says how many wait", async () => {
    const h = setup();
    const first = pick(h.ctx, { title: "First", choices });
    const second = pick(h.ctx, { title: "Second", choices });
    expect(h.editor.render(80).join("\n")).toContain("1 more waiting");
    h.answer(ENTER);
    await expect(first).resolves.toBe("Install");
    const frame = h.editor.render(80).join("\n");
    expect(frame).toContain("Second");
    expect(frame).not.toContain("waiting");
    h.answer(TAB, ENTER);
    await expect(second).resolves.toBe("Decline");
  });

  it("moves to a replacement editor, and declines when the session ends", async () => {
    const h = setup();
    const answer = pick(h.ctx, { title: "Carry", choices });
    const replacement = h.create();
    expect(replacement.render(80).join("\n")).toContain("PICK");
    vi.setSystemTime(Date.now() + 1000);
    replacement.handleInput(ENTER);
    await expect(answer).resolves.toBe("Install");
    const ended = pick(h.ctx, { title: "End", choices });
    h.factory.dispose();
    await expect(ended).resolves.toBeUndefined();
    expect(pickAvailable()).toBe(false);
  });

  it("asks yes or no, with pi's dialogs standing in without a modal editor", async () => {
    const h = setup();
    const yes = confirm(h.ctx, "Switch worktree", "Switch into feat?");
    expect(h.menu()).toContain("→ Yes");
    h.answer(ENTER);
    await expect(yes).resolves.toBe(true);
    const no = confirm(h.ctx, "Delete branch");
    h.answer(TAB, ENTER);
    await expect(no).resolves.toBe(false);
    h.factory.dispose();
    await expect(
      pick(h.ctx, { title: "Title", message: "More", choices }),
    ).resolves.toBe("fallback");
    expect(h.ui.select).toHaveBeenCalledWith(
      "Title\nMore",
      ["Install", "Decline"],
      { signal: expect.any(AbortSignal) },
    );
    await expect(confirm(h.ctx, "Sure", "Really?")).resolves.toBe(true);
    expect(h.ui.confirm).toHaveBeenCalledWith("Sure", "Really?", {
      signal: expect.any(AbortSignal),
    });
  });
});

describe("a question of a session that ended", () => {
  it("does not come up in the editor of the one that took its place", async () => {
    const h = setup();
    const old = { ...h.ctx, hasUI: true, ui: { ...h.ctx.ui } };
    const waiting = pick(old as ExtensionContext, { title: "Old", choices });
    endQuestions(old as ExtensionContext);
    await expect(waiting).resolves.toBeUndefined();
    await expect(
      pick(old as ExtensionContext, { title: "Old", choices }),
    ).resolves.toBeUndefined();
    // Once it is replaced, pi refuses the context itself.
    const stale = {
      get ui() {
        throw new Error("stale");
      },
    } as unknown as ExtensionContext;
    await expect(confirm(stale, "Old")).resolves.toBe(false);
    expect(h.menu()).toBe("");
    const mine = pick(h.ctx, { title: "New", choices });
    h.answer(ENTER);
    await expect(mine).resolves.toBe("Install");
  });
});

describe("a question over RPC", () => {
  /** Pi's RPC dialogs: each request waits for `answer`, or its signal. */
  function client() {
    const sent: [string, ...unknown[]][] = [];
    const answers: ((value: unknown) => void)[] = [];
    const ask =
      (method: string) =>
      (...args: unknown[]) => {
        const { signal } = args.pop() as { signal: AbortSignal };
        sent.push([method, ...args]);
        return new Promise((resolve) => {
          answers.push(resolve);
          signal.addEventListener("abort", () => resolve(undefined));
        });
      };
    const ui = {
      setStatus: (key: string, text?: string) =>
        sent.push(["setStatus", key, text && JSON.parse(text)]),
      select: ask("select"),
      confirm: ask("confirm"),
      input: ask("input"),
    };
    const ctx = { mode: "rpc", hasUI: true, ui } as unknown as ExtensionContext;
    const records = () =>
      sent.flatMap(([method, , record]) =>
        method === "setStatus" && record ? [record] : [],
      ) as Record<string, unknown>[];
    return { ctx, sent, answers, records };
  }

  it("sends what the terminal shows right before pi's request, and clears it right after", async () => {
    const c = client();
    const picked = pick(c.ctx, {
      kind: "stop",
      objective: "k",
      title: "Title",
      message: "More",
      choices,
      initial: 1,
    });
    expect(c.sent).toEqual([
      [
        "setStatus",
        "orca.pi/question",
        {
          v: 1,
          type: "asked",
          id: expect.any(String),
          kind: "stop",
          objective: "k",
          title: "Title",
          message: "More",
          choices,
          default: "Decline",
        },
      ],
      ["select", "Title\nMore", ["Decline", "Install"]],
      ["setStatus", "orca.pi/question", undefined],
    ]);
    expect(pickPending()).toBe(true);
    c.answers[0]("Install");
    await expect(picked).resolves.toBe("Install");
    expect(pickPending()).toBe(false);
    expect(c.records()).toHaveLength(1);
  });

  it("starts a client where the terminal starts, and takes only what was offered", async () => {
    const c = client();
    const yes = confirm(c.ctx, "Sure", "Really?");
    const no = confirm(c.ctx, "Sure");
    const other = pick(c.ctx, { title: "Title", choices, initial: 1 });
    const typed = input(c.ctx, "Why?", "because");
    expect(c.records()).toMatchObject([
      { kind: "confirm", message: "Really?", default: "Yes" },
      { kind: "confirm", default: "Yes" },
      { kind: "pick", default: "Decline" },
      { kind: "input", title: "Why?", placeholder: "because" },
    ]);
    c.answers[0](true);
    c.answers[1](false);
    c.answers[2]("Something else");
    c.answers[3]("so");
    await expect(yes).resolves.toBe(true);
    await expect(no).resolves.toBe(false);
    await expect(other).resolves.toBeUndefined();
    await expect(typed).resolves.toBe("so");
  });

  it("says why a question was withdrawn, once, and heeds no answer after it", async () => {
    const c = client();
    const call = new AbortController();
    const time = new AbortController();
    const onWithdraw = vi.fn();
    const ask = (signal?: AbortSignal) =>
      pick(c.ctx, { title: "Title", choices, signal, onWithdraw });
    const asked = [ask(call.signal), ask(time.signal), ask(), ask()];
    const ids = c.records().map((record) => record.id);
    // An answer that came in the same breath as the abort is late too.
    c.answers[0]("Install");
    call.abort();
    time.abort(new DOMException("late", "TimeoutError"));
    c.answers[3]("Install");
    await expect(asked[3]).resolves.toBe("Install");
    endQuestions(c.ctx);
    await expect(Promise.all(asked.slice(0, 3))).resolves.toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(c.records().slice(4)).toEqual([
      { v: 1, type: "withdrawn", id: ids[0], reason: "aborted" },
      { v: 1, type: "withdrawn", id: ids[1], reason: "timeout" },
      { v: 1, type: "withdrawn", id: ids[2], reason: "session-ended" },
    ]);
    expect(onWithdraw).toHaveBeenCalledTimes(3);
    expect(pickPending()).toBe(false);
    // Nor is one asked that was withdrawn before.
    await expect(ask(call.signal)).resolves.toBeUndefined();
    expect(c.records()).toHaveLength(7);
  });

  it("withdraws a question once what it is about is over", async () => {
    const c = client();
    let end = () => {};
    const until = new Promise<void>((resolve) => {
      end = resolve;
    });
    const asked = pick(c.ctx, { title: "Title", choices, until });
    end();
    await expect(asked).resolves.toBeUndefined();
    expect(c.records()[1]).toMatchObject({ reason: "aborted" });
    expect(pickPending()).toBe(false);
  });

  it("withdraws what pi's own dialogs ask in the terminal when the session ends, which pi leaves open", async () => {
    const signals: AbortSignal[] = [];
    const open = (...args: unknown[]) => {
      signals.push((args.at(-1) as { signal: AbortSignal }).signal);
      return new Promise<never>(() => {});
    };
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: { input: open, confirm: open, select: open },
    } as unknown as ExtensionContext;
    const onWithdraw = vi.fn();
    const asked = [
      input(ctx, "Why?"),
      confirm(ctx, "Sure?"),
      pick(ctx, { title: "Title", choices, onWithdraw }),
    ];
    expect(signals.map((signal) => signal.aborted)).toEqual([
      false,
      false,
      false,
    ]);
    endQuestions(ctx);
    await expect(Promise.all(asked)).resolves.toEqual([
      undefined,
      false,
      undefined,
    ]);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(onWithdraw).toHaveBeenCalledOnce();
    // It is the session's end, so a command it cut short ends quietly.
    expect(questionsEnded(ctx)).toBe(true);
  });

  it("asks nothing more in a session that ended, whose successor asks as ever", async () => {
    const c = client();
    endQuestions(c.ctx);
    const onWithdraw = vi.fn();
    await expect(
      pick(c.ctx, { title: "Title", choices, onWithdraw }),
    ).resolves.toBeUndefined();
    await expect(confirm(c.ctx, "Sure")).resolves.toBe(false);
    await expect(input(c.ctx, "Why?")).resolves.toBeUndefined();
    expect(onWithdraw).toHaveBeenCalledOnce();
    expect(c.sent).toEqual([]);
    expect(pickPending()).toBe(false);
    const next = client();
    void pick(next.ctx, { title: "Title", choices });
    expect(pickPending()).toBe(true);
  });

  it("ends a command cut short at a question quietly, and no other", async () => {
    const fail = async () => {
      throw new Error("stale");
    };
    const c = client();
    const said = vi.fn();
    Object.assign(c.ctx.ui, { notify: said });
    const run = runCommand(c.ctx, async (ctx) => {
      ctx.ui.notify("Asking");
      await pick(ctx, { title: "Title", choices });
      ctx.ui.notify("Declined");
    });
    endQuestions(c.ctx);
    await expect(run).resolves.toBeUndefined();
    expect(said).toHaveBeenCalledExactlyOnceWith("Asking");
    // So does one that outlived its session, whatever it asked.
    const gone = {
      get ui(): never {
        throw new Error("This extension ctx is stale");
      },
    } as unknown as ExtensionContext;
    await expect(runCommand(gone, fail)).resolves.toBeUndefined();
    expect(() => tell(gone, "Nobody reads it", "error")).not.toThrow();
    // One that asked nothing failed on its own.
    const other = { ...c.ctx } as ExtensionContext;
    await expect(runCommand(other, fail)).rejects.toThrow("stale");
    // As did one whose session goes on after its question was withdrawn.
    const live = client();
    await expect(
      runCommand(live.ctx, async (ctx) => {
        const until = Promise.resolve();
        await pick(ctx, { title: "Title", choices, until });
        await fail();
      }),
    ).rejects.toThrow("stale");
  });

  it("withdraws only the questions of the signals named", async () => {
    const c = client();
    const [mine, theirs] = [new AbortController(), new AbortController()];
    const first = input(c.ctx, "Mine", undefined, { signal: mine.signal });
    const second = input(c.ctx, "Theirs", undefined, { signal: theirs.signal });
    withdrawQuestions(new Set([mine.signal]));
    await expect(first).resolves.toBeUndefined();
    expect(pickPending()).toBe(true);
    c.answers[1]("yes");
    await expect(second).resolves.toBe("yes");
  });

  it("fails as pi's request does, and leaves nothing waiting", async () => {
    const c = client();
    Object.assign(c.ctx.ui, {
      select: () => {
        throw new Error("stale");
      },
    });
    await expect(pick(c.ctx, { title: "Title", choices })).rejects.toThrow(
      "stale",
    );
    expect(pickPending()).toBe(false);
  });
});
