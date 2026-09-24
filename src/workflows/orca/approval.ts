import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Key,
  Markdown,
  type MarkdownTheme,
  matchesKey,
  type TUI,
  truncateToWidth,
} from "@earendil-works/pi-tui";

type Action = "accept" | "details" | "decline";

function markdownTheme(theme: Theme): MarkdownTheme {
  return {
    heading: (text) => theme.fg("mdHeading", text),
    link: (text) => theme.fg("mdLink", text),
    linkUrl: (text) => theme.fg("mdLinkUrl", text),
    code: (text) => theme.fg("mdCode", text),
    codeBlock: (text) => theme.fg("mdCodeBlock", text),
    codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
    quote: (text) => theme.fg("mdQuote", text),
    quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
    hr: (text) => theme.fg("mdHr", text),
    listBullet: (text) => theme.fg("mdListBullet", text),
    bold: (text) => theme.bold(text),
    italic: (text) => theme.italic(text),
    underline: (text) => theme.underline(text),
    strikethrough: (text) => theme.strikethrough(text),
  };
}

/**
 * Decide on a Markdown summary while keeping the decision controls on screen.
 * With `details`, a third action opens the full Markdown document for reading;
 * Esc returns from it to the decision.
 */
export function createApprovalComponent(params: {
  tui: TUI;
  theme: Theme;
  title: string;
  document: string;
  details?: string;
  signal?: AbortSignal;
  labels?: { accept: string; decline: string; details?: string };
  done: (approved: boolean) => void;
}): Component & { dispose(): void } {
  const { tui, theme, title, signal, done } = params;
  const md = markdownTheme(theme);
  const summary = new Markdown(params.document, 0, 0, md);
  const details =
    params.details === undefined
      ? undefined
      : new Markdown(params.details, 0, 0, md);
  const actions: Action[] = details
    ? ["accept", "details", "decline"]
    : ["accept", "decline"];
  const accept = params.labels?.accept ?? "Approve";
  const decline = params.labels?.decline ?? "Decline";
  const label = {
    accept,
    decline,
    details: params.labels?.details ?? "Full document",
  };
  let selected = actions.length - 1;
  let reading = false;
  let offset = 0;
  let pageSize = 1;
  let lineCount = 0;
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
      const body = reading && details ? details : summary;
      const lines = body.render(width);
      lineCount = lines.length;
      const choices = reading
        ? `Esc back to ${accept.toLowerCase()} / ${decline.toLowerCase()}`
        : actions
            .map((action, i) =>
              i === selected ? `[${label[action]}]` : ` ${label[action]} `,
            )
            .join(" ");
      const footer = [
        theme.fg("accent", choices),
        theme.fg(
          "dim",
          reading
            ? "Enter / Esc back"
            : width < 40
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
      const heading = reading ? `${title} · ${label.details}` : title;
      const rendered = [
        theme.fg("accent", theme.bold(heading)),
        ...lines.slice(offset, offset + pageSize),
        theme.fg("dim", position),
        ...footer,
      ];
      // At extremely short terminal heights, retain the decision row first.
      return (height < 3 ? [theme.fg("accent", choices)] : rendered).map(
        (line) => truncateToWidth(line, width),
      );
    },
    invalidate() {
      summary.invalidate();
      details?.invalidate();
    },
    handleInput(data) {
      if (finished) return;
      if (matchesKey(data, Key.ctrl("c"))) {
        finish(false);
        return;
      }
      if (reading) {
        if (
          matchesKey(data, Key.escape) ||
          matchesKey(data, Key.enter) ||
          matchesKey(data, "q")
        ) {
          reading = false;
          offset = 0;
          tui.requestRender();
          return;
        }
      } else if (matchesKey(data, Key.escape)) {
        finish(false);
        return;
      } else if (matchesKey(data, Key.enter)) {
        if (actions[selected] !== "details") {
          finish(actions[selected] === "accept");
          return;
        }
        reading = true;
        offset = 0;
      } else if (matchesKey(data, Key.tab) || matchesKey(data, Key.right))
        selected = (selected + 1) % actions.length;
      else if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left))
        selected = (selected + actions.length - 1) % actions.length;
      if (matchesKey(data, Key.up) || matchesKey(data, "k")) offset--;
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
    details?: string;
    signal?: AbortSignal;
    labels?: { accept: string; decline: string; details?: string };
  } = {},
): Promise<boolean> {
  if (options.signal?.aborted) return false;
  if (ctx.mode !== "tui")
    return ctx.ui.confirm(title, options.details ?? document, options);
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
