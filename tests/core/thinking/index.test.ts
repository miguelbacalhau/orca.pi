import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { wireThinking } from "../../../src/core/thinking/index.ts";

/** A session whose events the wiring hears, and what it does to Pi's working line. */
function wired({ mode = "tui", columns = 60 } = {}) {
  const handlers = new Map<string, (event: object, ctx: object) => void>();
  const setting = { hidden: true };
  const ui = { setWorkingMessage: vi.fn(), setHiddenThinkingLabel: vi.fn() };
  wireThinking(
    {
      on: (event: string, handler: never) => handlers.set(event, handler),
    } as unknown as ExtensionAPI,
    { hidden: () => setting.hidden, columns: () => columns },
  );
  const ctx = { mode, cwd: "/r", ui };
  const emit = (type: string, fields: object = {}) =>
    handlers.get(type)?.({ type, ...fields }, ctx);
  const message = (...thinking: string[]) => ({
    role: "assistant",
    content: thinking.map((text) => ({ type: "thinking", thinking: text })),
  });
  return {
    ui,
    setting,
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
