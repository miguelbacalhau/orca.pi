import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Focusable,
  Input,
  Key,
  matchesKey,
  Text,
  type TUI,
  truncateToWidth,
} from "@earendil-works/pi-tui";

/** Keep the saved problem readable while the user enters a correction. */
export function createResolutionComponent(params: {
  tui: TUI;
  theme: Theme;
  title: string;
  problem: string;
  signal?: AbortSignal;
  done: (value: string | undefined) => void;
}): Component & Focusable & { dispose(): void } {
  const { tui, theme, signal, done } = params;
  const body = new Text(params.problem, 0, 0);
  const input = new Input();
  let offset = 0;
  let pageSize = 1;
  let lineCount = 0;
  let finished = false;
  const dispose = () => {
    finished = true;
    signal?.removeEventListener("abort", abort);
  };
  const finish = (value?: string) => {
    if (finished) return;
    dispose();
    done(value?.trim() || undefined);
  };
  const abort = () => finish();
  input.onSubmit = finish;
  input.onEscape = () => finish();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  return {
    get focused() {
      return input.focused;
    },
    set focused(value) {
      input.focused = value;
    },
    render(width) {
      const height = Math.max(1, tui.terminal.rows - 2);
      const lines = body.render(width);
      lineCount = lines.length;
      pageSize = Math.max(0, height - 5);
      offset = Math.max(0, Math.min(offset, lineCount - pageSize));
      const field = input.render(width);
      if (height < 5) return field.slice(0, height);
      return [
        theme.fg("accent", theme.bold(params.title)),
        ...lines.slice(offset, offset + pageSize),
        theme.fg(
          "dim",
          `${lineCount ? offset + 1 : 0}–${Math.min(offset + pageSize, lineCount)} / ${lineCount} · ↑↓ / PgUp/PgDn scroll`,
        ),
        theme.fg("accent", "Your correction"),
        ...field,
        theme.fg(
          "dim",
          width < 60
            ? "Enter retry · Esc cancel"
            : "Enter submits and retries · Esc or empty input leaves pending",
        ),
      ].map((line) => truncateToWidth(line, width));
    },
    invalidate() {
      body.invalidate();
      input.invalidate();
    },
    handleInput(data) {
      if (finished) return;
      if (matchesKey(data, Key.ctrl("c")) || matchesKey(data, Key.escape))
        finish();
      else if (matchesKey(data, Key.pageUp)) offset -= Math.max(1, pageSize);
      else if (matchesKey(data, Key.pageDown)) offset += Math.max(1, pageSize);
      else if (matchesKey(data, Key.up)) offset--;
      else if (matchesKey(data, Key.down)) offset++;
      else input.handleInput(data);
      offset = Math.max(0, Math.min(offset, lineCount - pageSize));
      tui.requestRender();
    },
    dispose,
  };
}
export async function requestCorrection(
  ctx: ExtensionContext,
  title: string,
  problem: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  if (ctx.mode !== "tui")
    return ctx.ui.input(
      `${title}\n\n${problem}\n\nYour correction (empty leaves pending)`,
      "Describe the correction or clarify the requirement",
      { signal },
    );
  return ctx.ui.custom<string | undefined>(
    (tui, theme, _keys, done) =>
      createResolutionComponent({ tui, theme, title, problem, signal, done }),
    { overlay: true, overlayOptions: { width: "100%", margin: 1 } },
  );
}
