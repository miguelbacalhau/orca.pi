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
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInsertMode,
  modalEditorFactory,
} from "../../../src/core/modal/editor.ts";
import {
  confirm,
  createPickMode,
  pick,
  pickAvailable,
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
});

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
  // The choices are rows of the input itself, never an overlay.
  const menu = () => {
    const frame = editor.render(80);
    if (!frame.some((row) => row.includes("PICK"))) return "";
    expect(overlays).toEqual([]);
    return frame.filter((row) => /│ +(→ | {2})\S/.test(row)).join("\n");
  };
  return { ctx, ui, editor, factory, create, send, menu };
}

const choices = [
  { label: "Install", description: "write .orca/setup" },
  { label: "Decline" },
];

describe("pick mode", () => {
  it("does not accept an arriving question with the draft's Enter", async () => {
    const h = setup();
    h.send("i", "d");
    const result = pick(h.ctx, { title: "Unexpected question", choices });
    h.send(ENTER);
    expect(h.editor.render(80).join("\n")).toContain("PICK");
    h.send(TAB, ENTER);
    await expect(result).resolves.toBe("Decline");
    expect(h.editor.getText()).toBe("d");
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
    // Typing reaches neither the draft nor the choice.
    h.send("x", TAB);
    expect(h.menu()).toContain("→ Decline");
    h.send(ENTER);
    await expect(answer).resolves.toBe("Decline");
    expect(h.editor.render(80).join("\n")).toContain("INSERT");
    expect(h.editor.getText()).toBe("draft");
    expect(h.menu()).toBe("");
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
    h.send("j");
    expect(h.menu()).toContain("→ Install");
    h.send("k", "k", ENTER);
    await expect(answer).resolves.toBe("Install");
    expect(h.editor.render(80).join("\n")).toContain("NORMAL");
  });

  it("cancels on Esc, Ctrl+C, or abort", async () => {
    const h = setup();
    const escaped = pick(h.ctx, { title: "A", choices });
    h.send(ESC);
    await expect(escaped).resolves.toBeUndefined();
    const interrupted = pick(h.ctx, { title: "B", choices });
    h.send("\x03");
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
    h.send(ENTER);
    await expect(first).resolves.toBe("Install");
    const frame = h.editor.render(80).join("\n");
    expect(frame).toContain("Second");
    expect(frame).not.toContain("waiting");
    h.send(TAB, ENTER);
    await expect(second).resolves.toBe("Decline");
  });

  it("moves to a replacement editor, and declines when the session ends", async () => {
    const h = setup();
    const answer = pick(h.ctx, { title: "Carry", choices });
    const replacement = h.create();
    expect(replacement.render(80).join("\n")).toContain("PICK");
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
    h.send(ENTER);
    await expect(yes).resolves.toBe(true);
    const no = confirm(h.ctx, "Delete branch");
    h.send(TAB, ENTER);
    await expect(no).resolves.toBe(false);
    h.factory.dispose();
    await expect(
      pick(h.ctx, { title: "Title", message: "More", choices }),
    ).resolves.toBe("fallback");
    expect(h.ui.select).toHaveBeenCalledWith(
      "Title\nMore",
      ["Install", "Decline"],
      undefined,
    );
    await expect(confirm(h.ctx, "Sure", "Really?")).resolves.toBe(true);
    expect(h.ui.confirm).toHaveBeenCalledWith("Sure", "Really?");
  });
});
