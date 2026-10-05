import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { ORCA_ART, ORCA_WORDMARK } from "./art.ts";

/** Columns between the art and the text block. */
const GAP = 4;
/** Terminal rows the art needs to leave room for the chat and editor below it. */
const MIN_ROWS_FOR_ART = ORCA_ART.length + 12;

const ART_WIDTH = Math.max(...ORCA_ART.map((row) => visibleWidth(row)));

/** A key and what it does, shown under the wordmark. */
export interface HeaderHint {
  key: string;
  description: string;
}

/** Shade the art by density: solid blocks stand out, light texture recedes. */
function shade(theme: Theme, row: string): string {
  return row
    .padEnd(ART_WIDTH)
    .replace(/[█▓]+|▒+|░+/g, (run) =>
      theme.fg(
        run[0] === "▒" ? "muted" : run[0] === "░" ? "dim" : "accent",
        run,
      ),
    );
}

/**
 * The startup greeting: the orca art with the ORCA wordmark and the modal keys
 * to its right when the terminal is wide and tall enough, else the text alone.
 */
export function createHeader(
  theme: Theme,
  version: string,
  hints: () => HeaderHint[],
  terminalRows: () => number,
) {
  return {
    invalidate() {},
    render(width: number): string[] {
      if (width <= 0) return [];
      const keyWidth = Math.max(0, ...hints().map((h) => visibleWidth(h.key)));
      const text = [
        ...ORCA_WORDMARK.map((row) => theme.bold(theme.fg("accent", row))),
        theme.fg("muted", `on pi v${version}`),
        "",
        ...hints().map(
          (h) =>
            `${theme.fg("accent", h.key.padEnd(keyWidth))}  ${theme.fg("muted", h.description)}`,
        ),
      ];
      const textWidth = Math.max(...text.map((row) => visibleWidth(row)));
      const fitsArt =
        ART_WIDTH + GAP + textWidth <= width &&
        terminalRows() >= MIN_ROWS_FOR_ART;
      if (!fitsArt) return text.map((row) => truncateToWidth(row, width));

      // Center the text against the art so the wordmark sits beside the head.
      const top = Math.max(0, Math.floor((ORCA_ART.length - text.length) / 2));
      return Array.from(
        { length: Math.max(ORCA_ART.length, top + text.length) },
        (_, i) => {
          const art = ORCA_ART[i];
          const right = text[i - top] ?? "";
          const left =
            art === undefined ? " ".repeat(ART_WIDTH) : shade(theme, art);
          return right ? `${left}${" ".repeat(GAP)}${right}` : left.trimEnd();
        },
      );
    },
  };
}
