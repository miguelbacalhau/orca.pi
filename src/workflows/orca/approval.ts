import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Markdown,
  type MarkdownTheme,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { pick, pickAvailable } from "../../core/modal/api.ts";
import { ChipLines, chip } from "../../core/notice/api.ts";
import { ORCA, orcaNotice } from "./notice.ts";

/** The entry type of a document Orca asks the user to decide on. */
export const ORCA_DOCUMENT = "orca:document";

/** What a document entry persists: the summary, and the full text if any. */
export interface DocumentData {
  title: string;
  summary: string;
  details?: string;
}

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

function isDocumentData(data: unknown): data is DocumentData {
  const candidate = data as Partial<DocumentData> | undefined;
  return (
    typeof candidate?.title === "string" &&
    typeof candidate.summary === "string" &&
    (candidate.details === undefined || typeof candidate.details === "string")
  );
}

/**
 * A document in the chat: the Orca chip and its title, then the Markdown
 * hung under the title's first column. Collapsed it shows the summary and
 * says how to see the rest; expanded, the full document.
 */
export function renderDocument(
  theme: Theme,
  data: DocumentData,
  expanded: boolean,
  pad = 1,
): Component {
  const lead = `${chip(theme, ORCA)} `;
  const more = data.details !== undefined && !expanded;
  const head = new ChipLines(
    lead,
    theme.fg("text", theme.bold(data.title)),
    more ? [theme.fg("dim", "ctrl+o expands the full document")] : [],
    pad,
  );
  const body = new Markdown(
    expanded && data.details !== undefined ? data.details : data.summary,
    0,
    0,
    markdownTheme(theme),
  );
  const hang = " ".repeat(pad + visibleWidth(lead));
  return {
    render(width) {
      const room = Math.max(1, width - 2 * pad - visibleWidth(lead));
      return [
        ...head.render(width),
        "",
        ...body.render(room).map((line) => hang + line),
      ];
    },
    invalidate() {
      head.invalidate();
      body.invalidate();
    },
  };
}

/** Registers how document entries draw in the chat. */
export function registerDocuments(pi: ExtensionAPI): void {
  pi.registerEntryRenderer<DocumentData>(
    ORCA_DOCUMENT,
    (entry, options, theme) =>
      isDocumentData(entry.data)
        ? renderDocument(theme, entry.data, options.expanded)
        : undefined,
  );
}

/**
 * Decide on a Markdown document. In the TUI the document lands in the chat
 * as a lasting entry, and the decision is a pick in the input: accept, the
 * full document when there is one — it expands the entry in place and asks
 * again — or decline, which is selected first. The decision is recorded in
 * the chat too, unless the pick was aborted or the session ended under it.
 * Elsewhere pi's confirm dialog asks, with the full document as its message.
 */
export async function approveDocument(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  title: string,
  document: string,
  options: {
    details?: string;
    signal?: AbortSignal;
    labels?: { accept: string; decline: string; details?: string };
  } = {},
): Promise<boolean> {
  const { signal, details } = options;
  if (signal?.aborted) return false;
  if (ctx.mode !== "tui")
    return ctx.ui.confirm(
      title,
      details ?? document,
      signal ? { signal } : undefined,
    );
  pi.appendEntry<DocumentData>(ORCA_DOCUMENT, {
    title,
    summary: document,
    ...(details === undefined ? {} : { details }),
  });
  const accept = options.labels?.accept ?? "Approve";
  const decline = options.labels?.decline ?? "Decline";
  const full = options.labels?.details ?? "Full document";
  const modal = pickAvailable();
  for (;;) {
    const expanded = ctx.ui.getToolsExpanded();
    const choices = [
      { label: accept },
      ...(details === undefined
        ? []
        : [
            {
              label: full,
              description: expanded
                ? "collapse the document in the chat back to its summary"
                : "expand the document in the chat",
            },
          ]),
      { label: decline },
    ];
    const choice = await pick(ctx, {
      title,
      choices,
      initial: choices.length - 1,
      signal,
    });
    if (details !== undefined && choice === full) {
      ctx.ui.setToolsExpanded(!expanded);
      continue;
    }
    const approved = choice === accept;
    if (!signal?.aborted && !(modal && !pickAvailable()))
      orcaNotice(
        pi,
        `${approved ? "Approved" : "Declined"}: ${title}`,
        approved ? "success" : "info",
      );
    return approved;
  }
}
