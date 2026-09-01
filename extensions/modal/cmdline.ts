import { matchesKey, visibleWidth } from "@earendil-works/pi-tui";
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

/** Inverse-video cursor cell: always the last visible cell of the cmd line. */
const CURSOR = "\x1b[7m \x1b[0m";

/**
 * Grapheme segmenter, mirroring how pi-tui measures width: clipping walks whole
 * clusters so a base char and its combining marks are kept or dropped together.
 */
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Keep the rightmost part of `text` that fits `width` visible columns. A wide
 * cluster straddling the boundary is dropped whole, leaving the line one column
 * short rather than half a glyph or an orphaned combining mark.
 */
function clipToTail(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  const clusters = Array.from(
    graphemes.segment(text),
    (piece) => piece.segment,
  );
  const tail: string[] = [];
  let used = 0;
  for (let i = clusters.length - 1; i >= 0; i--) {
    const cluster = clusters[i] as string;
    const clusterWidth = visibleWidth(cluster);
    if (used + clusterWidth > width) break;
    tail.unshift(cluster);
    used += clusterWidth;
  }
  // A cluster that occupies no column of its own would attach to whatever the
  // terminal drew before it, so the tail never starts with one.
  while (tail.length > 0 && visibleWidth(tail[0] as string) === 0) tail.shift();
  return tail.join("");
}

/**
 * The `:` command line. Buffer state lives in the returned instance's closure,
 * so each created mode is independent, and `onEnter` clears it — re-entering
 * after a cancel always starts from an empty line. Esc is not handled here: the
 * editor pops to normal before a mode ever sees it.
 *
 * `render` returns one content line — `:` + buffer + the cursor cell — drawn
 * inside the editor's own chrome, an input-box look-alike. The real editor
 * buffer is never touched: nothing here reads or writes the editor's text, so a
 * draft survives the whole cmd round-trip and simply reappears when the surface
 * stops being drawn.
 */
export function createCmdMode(): ModeDefinition {
  let buffer = "";
  return {
    name: "cmd",
    entryKey: ":",
    color: "error",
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
      // One column is reserved for the cursor; on overflow the head of the
      // prefix is clipped so the most recent input stays visible.
      return [clipToTail(`:${buffer}`, Math.max(0, width - 1)) + CURSOR];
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
