import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { commandByName } from "./registry.ts";
import type {
  CommandDefinition,
  ModeContext,
  ModeDefinition,
} from "./types.ts";

/** True for a single in-band printable char (space through ~, plus non-ASCII). */
function isPrintable(data: string): boolean {
  if (data.length !== 1) return false;
  const code = data.charCodeAt(0);
  return code >= 32 && code !== 127;
}

/**
 * Parse `name[ args]` and dispatch through the command registry, then pop to
 * normal. Dispatch is fire-and-forget: an async command keeps running after the
 * mode pops, and either failure path surfaces as an error notification rather
 * than an unhandled rejection.
 */
function executeLine(buffer: string, mode: ModeContext): void {
  const line = buffer.trim();
  if (line === "") {
    mode.switchTo("normal");
    return;
  }

  const space = line.indexOf(" ");
  const name = space === -1 ? line : line.slice(0, space);
  const args = space === -1 ? "" : line.slice(space + 1).trim();

  const command = commandByName(name);
  if (command === undefined) {
    mode.ctx.ui.notify(`unknown command: ${name}`, "error");
    mode.switchTo("normal");
    return;
  }

  try {
    // Promise.resolve adopts any thenable, including promises from another
    // realm that `instanceof Promise` would miss and leave unhandled.
    Promise.resolve(command.execute(args, mode.ctx)).catch((error: unknown) => {
      mode.ctx.ui.notify(String(error), "error");
    });
  } catch (error) {
    mode.ctx.ui.notify(String(error), "error");
  }
  mode.switchTo("normal");
}

/**
 * The `:` command line. Buffer state lives in the returned instance's closure,
 * so each created mode is independent, and `onEnter` clears it — re-entering
 * after a cancel always starts from an empty line. Esc is not handled here: the
 * editor pops to normal before a mode ever sees it.
 */
export function createCmdMode(): ModeDefinition {
  let buffer = "";
  return {
    name: "cmd",
    entryKey: ":",
    onEnter(mode) {
      buffer = "";
      mode.requestRender();
    },
    handleInput(data, mode) {
      if (matchesKey(data, "enter")) {
        executeLine(buffer, mode);
        return;
      }
      if (matchesKey(data, "backspace")) {
        if (buffer.length > 0) {
          buffer = buffer.slice(0, -1);
          mode.requestRender();
        }
        return;
      }
      if (isPrintable(data)) {
        buffer += data;
        mode.requestRender();
      }
      // Anything else (escape sequences, control chords, pastes) is swallowed.
    },
    render(width, _theme) {
      return [truncateToWidth(`:${buffer}`, width, "")];
    },
  };
}

/**
 * The substrate's seed commands. A fresh array every call; registering them is
 * the wiring item's job, not this module's.
 */
export function builtinCommands(): CommandDefinition[] {
  return [
    {
      name: "abort",
      description: "Abort the current agent operation",
      execute: (_args, ctx) => ctx.abort(),
    },
    {
      name: "quit",
      description: "Gracefully shut down pi",
      execute: (_args, ctx) => ctx.shutdown(),
    },
  ];
}
