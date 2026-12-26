import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Markdown,
  type MarkdownTheme,
} from "@earendil-works/pi-tui";
import { ChipLines, chip, chipFit, clipRows } from "../../core/notice/api.ts";
import { HEALTH } from "./health-runner.ts";
import { OBJECTIVE, ORCA } from "./notice.ts";

/** The entry type of a document the user decides on. */
export const ORCA_DOCUMENT = "orca:document";

/**
 * Whose document it is: health's (what a setup asks or would install) wears
 * the HEALTH chip, an objective's (a proposed plan) the OBJECTIVE one, and
 * the repository's the ORCA one.
 */
export type DocumentSource = "orca" | "objective" | "health";

const CHIPS = { orca: ORCA, objective: OBJECTIVE, health: HEALTH } as const;

/**
 * What a document entry persists: the summary, the full text if any, and
 * whose it is. An entry without `source`, as every one written before it
 * existed, is the repository's: so is a question of the setup that was
 * asked before health had a chip of its own.
 */
export interface DocumentData {
  title: string;
  summary: string;
  details?: string;
  source?: DocumentSource;
  /** The id of the question it asks in the chat (`asQuestion`). */
  question?: string;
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
      (typeof candidate.source === "string" &&
        Object.hasOwn(CHIPS, candidate.source))) &&
    (candidate.question === undefined || typeof candidate.question === "string")
  );
}

/**
 * A document in the chat: its source's chip (ORCA where it names none)
 * and its title, then the Markdown
 * hung under the title's first column. Collapsed it shows the summary and
 * says how to see the rest, but under a question; expanded, the full document.
 */
export function renderDocument(
  theme: Theme,
  data: DocumentData,
  expanded: boolean,
  pad = 1,
): Component {
  const lead = `${chip(theme, CHIPS[data.source ?? "orca"])} `;
  // What asks a question shows only that: the key is the user's to know.
  const more =
    data.details !== undefined && !expanded && data.question === undefined;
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
export function registerDocuments(
  pi: Pick<ExtensionAPI, "registerEntryRenderer">,
): void {
  pi.registerEntryRenderer<DocumentData>(
    ORCA_DOCUMENT,
    (entry, options, theme) =>
      isDocumentData(entry.data)
        ? renderDocument(theme, entry.data, options.expanded)
        : undefined,
  );
}

/** Puts a document in the chat, a lasting entry. */
export function postDocument(
  pi: Pick<ExtensionAPI, "appendEntry">,
  data: DocumentData,
): void {
  pi.appendEntry<DocumentData>(ORCA_DOCUMENT, data);
}
