import * as path from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { plainText } from "../layout/api.ts";
import { ChatRow, Lines, type RowSource, type RowText } from "./row.ts";

/** The most files a row names beside their count. */
const NAMED = 3;

/** `files` by their names, the first few and how many more: `a.ts, b.ts, c.ts, 1 more`. */
export function namedFiles(files: readonly string[]): string {
  const names = files.slice(0, NAMED).map((file) => path.basename(file));
  const more = files.length - names.length;
  return [...names, ...(more ? [`${more} more`] : [])].join(", ");
}

/**
 * The row of files that came in together, each a row's words: one says its
 * own, and several how many `noun` they are and their names, with a line for
 * each once it is opened.
 */
export function renderList(
  theme: Theme,
  source: RowSource,
  files: readonly RowText[],
  noun: string,
  expanded: boolean,
  pad?: number,
): Component {
  const [only] = files;
  if (files.length <= 1)
    return new ChatRow(
      theme,
      source,
      { row: only ?? { text: `No ${noun}` }, opened: expanded },
      pad,
    );
  const lines = files.map(({ text, details = [] }) => {
    const aside = details
      .filter(Boolean)
      .map((detail) => ` · ${detail}`)
      .join("");
    return (
      theme.fg("text", plainText(text)) + theme.fg("muted", plainText(aside))
    );
  });
  return new ChatRow(
    theme,
    source,
    {
      row: {
        text: `${files.length} ${noun}`,
        details: expanded ? [] : [namedFiles(files.map(({ text }) => text))],
      },
      opened: expanded,
      body: expanded ? [new Lines(lines)] : [],
    },
    pad,
  );
}
