import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Markdown,
  type MarkdownTheme,
} from "@earendil-works/pi-tui";
import { pick, pickAvailable } from "../../core/modal/api.ts";
import { ChipLines, chip, chipFit, clipRows } from "../../core/notice/api.ts";
import { OBJECTIVE, ORCA, objNotice, orcaNotice } from "./notice.ts";

/** The entry type of a document Orca asks the user to decide on. */
export const ORCA_DOCUMENT = "orca:document";

/**
 * Whose document it is: the repository's (the doctor's report, a lock
 * takeover) wears the ORCA chip, an objective's (a proposed plan) the
 * OBJECTIVE one.
 */
export type DocumentSource = "orca" | "objective";

/**
 * What a document entry persists: the summary, the full text if any, and
 * whose it is. An entry without `source`, as every one written before it
 * existed, is the repository's.
 */
export interface DocumentData {
  title: string;
  summary: string;
  details?: string;
  source?: DocumentSource;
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
    (candidate.details === undefined ||
      typeof candidate.details === "string") &&
    (candidate.source === undefined ||
      candidate.source === "orca" ||
      candidate.source === "objective")
  );
}

/**
 * A document in the chat: its source's chip (ORCA unless it is an
 * objective's) and its title, then the Markdown
 * hung under the title's first column. Collapsed it shows the summary and
 * says how to see the rest; expanded, the full document.
 */
export function renderDocument(
  theme: Theme,
  data: DocumentData,
  expanded: boolean,
  pad = 1,
): Component {
  const lead = `${chip(theme, data.source === "objective" ? OBJECTIVE : ORCA)} `;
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
  return {
    render(width) {
      const { hang, room } = chipFit(lead, pad, width);
      return [
        ...head.render(width),
        "",
        ...clipRows(
          body.render(room).map((line) => hang + line),
          width,
        ),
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

/** How a document decision is worded and recorded. */
export interface DocumentOptions {
  details?: string;
  /** Whose document it is, persisted with the entry; the repository's when omitted. */
  source?: DocumentSource;
  signal?: AbortSignal;
  question?: string;
  recordDecline?: boolean;
  labels?: { accept: string; decline: string; details?: string };
}

/**
 * Decide on a Markdown document. In the TUI the document lands in the chat
 * as a lasting entry, the durable record of what was asked, and the decision
 * is a pick in the input: accept, the full document when there is one — it
 * expands the entry in place and asks again — or decline, which is selected
 * first. The pick asks `question`, else the title. What came of the decision
 * is the caller's to say, once; a caller with nothing to say after a decline
 * passes `recordDecline`, which leaves one quiet `Declined: <title>` line,
 * unless the pick was aborted or the session ended under it. Elsewhere pi's
 * confirm dialog asks, with the full document as its message. A one-sentence
 * question needs no document: ask it with `core/modal`'s `confirm` instead.
 */
export async function approveDocument(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  title: string,
  document: string,
  options: DocumentOptions = {},
): Promise<boolean> {
  const accept = options.labels?.accept ?? "Approve";
  return (
    (await decideDocument(pi, ctx, title, document, {
      ...options,
      accepts: [accept],
    })) === accept
  );
}

/**
 * `approveDocument` with several ways to accept, listed first in order:
 * resolves to the accept label chosen, or undefined on decline or abort.
 * Outside the TUI with more than one accept, pi's selector asks, with the
 * full document in its title. `labels.accept` is unused here.
 */
export async function decideDocument(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  title: string,
  document: string,
  options: DocumentOptions & { accepts: readonly string[] },
): Promise<string | undefined> {
  const { signal, details, accepts, source } = options;
  const question = options.question ?? title;
  const decline = options.labels?.decline ?? "Decline";
  if (signal?.aborted) return undefined;
  if (ctx.mode !== "tui") {
    if (accepts.length === 1)
      return (await ctx.ui.confirm(
        question,
        details ?? document,
        signal ? { signal } : undefined,
      ))
        ? accepts[0]
        : undefined;
    const choice = await ctx.ui.select(
      `${question}\n\n${details ?? document}`,
      [...accepts, decline],
      signal ? { signal } : undefined,
    );
    return choice !== undefined && accepts.includes(choice)
      ? choice
      : undefined;
  }
  pi.appendEntry<DocumentData>(ORCA_DOCUMENT, {
    title,
    summary: document,
    ...(details === undefined ? {} : { details }),
    ...(source === undefined ? {} : { source }),
  });
  const full = options.labels?.details ?? "Full document";
  const modal = pickAvailable();
  for (;;) {
    const expanded = ctx.ui.getToolsExpanded();
    const choices = [
      ...accepts.map((label) => ({ label })),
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
      title: question,
      choices,
      initial: choices.length - 1,
      signal,
    });
    if (details !== undefined && choice === full) {
      ctx.ui.setToolsExpanded(!expanded);
      continue;
    }
    if (choice !== undefined && accepts.includes(choice)) return choice;
    if (
      options.recordDecline &&
      !signal?.aborted &&
      !(modal && !pickAvailable())
    )
      (source === "objective" ? objNotice : orcaNotice)(
        pi,
        `Declined: ${title}`,
        "quiet",
      );
    return undefined;
  }
}
