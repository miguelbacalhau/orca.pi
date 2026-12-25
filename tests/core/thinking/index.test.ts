import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { wireThinking } from "../../../src/core/thinking/index.ts";

/** A session whose events the wiring hears, and what it does to Pi's working line. */
function wired({ mode = "tui", columns = 60 } = {}) {
  const handlers = new Map<string, (event: object, ctx: object) => void>();
  const setting = { hidden: true };
  const size: { columns: number; resized?: (() => void) | undefined } = {
    columns,
  };
  const ui = { setWorkingMessage: vi.fn(), setHiddenThinkingLabel: vi.fn() };
  wireThinking(
    {
      on: (event: string, handler: never) => handlers.set(event, handler),
    } as unknown as ExtensionAPI,
    {
      hidden: () => setting.hidden,
      columns: () => size.columns,
      onResize: (listener) => {
        size.resized = listener;
        return () => {
          size.resized = undefined;
        };
      },
    },
  );
  /** The last message saved: a tool's result, as in the middle of a reply. */
  const saved = { role: "toolResult" };
  const result = () => ({
    type: "message",
    id: "m",
    parentId: null,
    message: { role: saved.role },
  });
  const ctx = {
    mode,
    cwd: "/r",
    ui,
    sessionManager: {
      // With a notice after it, which is no part of what the model reads.
      getLeafEntry: () => ({ type: "custom", id: "n", parentId: "m" }),
      getEntry: (id: string) => (id === "m" ? result() : undefined),
    },
  };
  const emit = (type: string, fields: object = {}) =>
    handlers.get(type)?.({ type, ...fields }, ctx);
  const message = (...thinking: string[]) => ({
    role: "assistant",
    content: thinking.map((text) => ({ type: "thinking", thinking: text })),
  });
  return {
    ui,
    saved,
    setting,
    size,
    emit,
    begin: () => {
      emit("agent_start");
      emit("message_start", { message: message() });
    },
    think: (...thinking: string[]) =>
      emit("message_update", { message: message(...thinking) }),
    line: () =>
      ui.setWorkingMessage.mock.calls.at(-1)?.[0] as string | undefined,
  };
}

describe("thinking while the model works", () => {
  it("draws nothing for hidden thinking in the chat", () => {
    const w = wired();
    w.emit("session_start");
    expect(w.ui.setHiddenThinkingLabel).toHaveBeenCalledWith("");
  });

  it("is the working line: one row, replaced by the next thought, gone with the reply", () => {
    const w = wired({ columns: 24 });
    w.emit("session_start");
    w.begin();
    expect(w.ui.setWorkingMessage).not.toHaveBeenCalled();
    w.think("Looking");
    w.think("Looking at it");
    w.think("Looking at it");
    expect(w.ui.setWorkingMessage.mock.calls).toEqual([
      ["Looking"],
      ["Looking at it"],
    ]);
    // It stays while tools run, until the model thinks again.
    w.emit("message_start", { message: { role: "toolResult" } });
    w.emit("message_start", { message: { role: "assistant", content: [] } });
    w.emit("message_update", { message: { role: "assistant", content: [] } });
    expect(w.line()).toBe("Looking at it");
    w.think("A thought that is much longer than the line");
    expect(w.line()).toBe("A thought that is m…");
    // However the reply ends, Pi's own line is back.
    w.emit("agent_end");
    expect(w.line()).toBeUndefined();
    expect(w.ui.setWorkingMessage).toHaveBeenCalledTimes(4);
    w.emit("agent_end");
    expect(w.ui.setWorkingMessage).toHaveBeenCalledTimes(4);
  });

  it("is not shown twice: not while the chat shows thinking", () => {
    const w = wired();
    w.setting.hidden = false;
    w.emit("session_start");
    w.begin();
    w.think("Visible above");
    expect(w.ui.setWorkingMessage).not.toHaveBeenCalled();
    // `ctrl+t` in the middle of a reply shows from the model's next message.
    w.setting.hidden = true;
    w.think("Still above");
    expect(w.ui.setWorkingMessage).not.toHaveBeenCalled();
    w.emit("message_start", { message: { role: "assistant", content: [] } });
    w.think("Now here");
    expect(w.line()).toBe("Now here");
    w.setting.hidden = false;
    w.emit("message_start", { message: { role: "assistant", content: [] } });
    expect(w.line()).toBeUndefined();
    w.think("Above again");
    expect(w.ui.setWorkingMessage).toHaveBeenCalledTimes(2);
  });

  it("is gone when another message is put to the model in the middle of a reply", () => {
    const w = wired();
    w.emit("session_start");
    w.begin();
    w.think("About the first");
    expect(w.line()).toBe("About the first");
    // A result of a tool keeps it; the user's steering does not.
    w.emit("message_start", { message: { role: "toolResult" } });
    expect(w.line()).toBe("About the first");
    w.emit("message_start", { message: { role: "user", content: [] } });
    expect(w.line()).toBeUndefined();
    w.emit("message_start", { message: { role: "assistant", content: [] } });
    w.think("About the second");
    w.emit("session_compact");
    expect(w.line()).toBeUndefined();
  });

  it("is gone at a message Pi put to the model without saying so, and when the message begins anew", () => {
    const w = wired();
    w.emit("session_start");
    w.begin();
    w.think("About the first");
    // A message that waited for the turn's end is saved with no event.
    w.saved.role = "custom";
    w.emit("message_start", { message: { role: "assistant", content: [] } });
    expect(w.line()).toBeUndefined();
    w.think("About the second");
    expect(w.line()).toBe("About the second");
    // The provider began the message again, and it has no thought now.
    w.think();
    expect(w.line()).toBeUndefined();
  });

  it("is cut again when the terminal gets narrower, and hears no resize after the reply", () => {
    const w = wired({ columns: 60 });
    w.emit("session_start");
    w.begin();
    w.think("A thought that is much longer than the line");
    expect(w.line()).toBe("A thought that is much longer than the line");
    w.size.columns = 24;
    w.size.resized?.();
    expect(w.line()).toBe("A thought that is m…");
    w.emit("agent_end");
    expect(w.size.resized).toBeUndefined();
    w.begin();
    expect(w.size.resized).toBeDefined();
    w.emit("session_shutdown");
    expect(w.size.resized).toBeUndefined();
  });

  it("touches no working line outside a terminal", () => {
    const w = wired({ mode: "rpc" });
    w.emit("session_start");
    w.begin();
    w.think("Unseen");
    w.emit("agent_end");
    expect(w.ui.setWorkingMessage).not.toHaveBeenCalled();
    expect(w.ui.setHiddenThinkingLabel).not.toHaveBeenCalled();
  });
});
