import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Key,
  matchesKey,
  Text,
  type TUI,
  truncateToWidth,
} from "@earendil-works/pi-tui";

/** Review the entire document while keeping the decision controls on screen. */
export function createApprovalComponent(params: {
  tui: TUI;
  theme: Theme;
  title: string;
  document: string;
  signal?: AbortSignal;
  labels?: { accept: string; decline: string };
  done: (approved: boolean) => void;
}): Component & { dispose(): void } {
  const { tui, theme, title, document, signal, done } = params;
  const body = new Text(document, 0, 0);
  let offset = 0;
  let pageSize = 1;
  let lineCount = 0;
  let approved = false;
  let finished = false;
  const dispose = () => {
    finished = true;
    signal?.removeEventListener("abort", abort);
  };
  const finish = (value: boolean) => {
    if (finished) return;
    dispose();
    done(value);
  };
  const abort = () => finish(false);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();

  return {
    render(width) {
      // Match the overlay's one-row top/bottom margins. Only the body scrolls.
      const height = Math.max(1, tui.terminal.rows - 2);
      const lines = body.render(width);
      lineCount = lines.length;
      const accept = params.labels?.accept ?? "Approve";
      const decline = params.labels?.decline ?? "Decline";
      const actions = approved
        ? `[${accept}]  ${decline}`
        : ` ${accept}  [${decline}]`;
      const footer = [
        theme.fg("accent", actions),
        theme.fg(
          "dim",
          width < 40
            ? "Tab choose · Enter OK"
            : `Tab choose · Enter confirm · Esc ${decline.toLowerCase()}`,
        ),
        theme.fg(
          "dim",
          width < 40
            ? "↑↓ scroll · PgUp/PgDn"
            : "↑↓ / j k scroll · PgUp/PgDn · Home/End",
        ),
      ].slice(0, Math.max(1, height - 2));
      pageSize = Math.max(0, height - footer.length - 2);
      offset = Math.max(0, Math.min(offset, lineCount - pageSize));
      const position = `${lineCount ? offset + 1 : 0}–${Math.min(offset + pageSize, lineCount)} / ${lineCount}`;
      const rendered = [
        theme.fg("accent", theme.bold(title)),
        ...lines.slice(offset, offset + pageSize),
        theme.fg("dim", position),
        ...footer,
      ];
      // At extremely short terminal heights, retain the decision row first.
      return (height < 3 ? [theme.fg("accent", actions)] : rendered).map(
        (line) => truncateToWidth(line, width),
      );
    },
    invalidate: () => body.invalidate(),
    handleInput(data) {
      if (finished) return;
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
        finish(false);
        return;
      }
      if (matchesKey(data, Key.enter)) {
        finish(approved);
        return;
      }
      if (
        matchesKey(data, Key.tab) ||
        matchesKey(data, Key.left) ||
        matchesKey(data, Key.right)
      )
        approved = !approved;
      else if (matchesKey(data, Key.up) || matchesKey(data, "k")) offset--;
      else if (matchesKey(data, Key.down) || matchesKey(data, "j")) offset++;
      else if (matchesKey(data, Key.pageUp)) offset -= Math.max(1, pageSize);
      else if (matchesKey(data, Key.pageDown)) offset += Math.max(1, pageSize);
      else if (matchesKey(data, Key.home)) offset = 0;
      else if (matchesKey(data, Key.end)) offset = lineCount;
      offset = Math.max(0, Math.min(offset, lineCount - pageSize));
      tui.requestRender();
    },
    dispose,
  };
}

export async function approveDocument(
  ctx: ExtensionContext,
  title: string,
  document: string,
  options: {
    signal?: AbortSignal;
    labels?: { accept: string; decline: string };
  } = {},
): Promise<boolean> {
  if (options.signal?.aborted) return false;
  if (ctx.mode !== "tui") return ctx.ui.confirm(title, document, options);
  return ctx.ui.custom<boolean>(
    (tui, theme, _keys, done) =>
      createApprovalComponent({
        tui,
        theme,
        title,
        document,
        ...options,
        done,
      }),
    { overlay: true, overlayOptions: { width: "100%", margin: 1 } },
  );
}
