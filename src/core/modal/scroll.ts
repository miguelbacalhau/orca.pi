import { matchesKey } from "@earendil-works/pi-tui";

/** How far to scroll: in rows or pages, negative up, or to an end. */
export type Scroll = { rows: number } | { pages: number } | "start" | "end";

/** Pi's own keys for its chat, for whatever covers it. */
export const SCROLL_KEYS = [
  ["tui.altScreen.pageUp", { pages: -1 }],
  ["tui.altScreen.pageDown", { pages: 1 }],
  ["tui.altScreen.halfPageUp", { pages: -0.5 }],
  ["tui.altScreen.halfPageDown", { pages: 0.5 }],
  ["tui.altScreen.lineUp", { rows: -1 }],
  ["tui.altScreen.lineDown", { rows: 1 }],
  ["tui.altScreen.top", "start"],
  ["tui.altScreen.bottom", "end"],
] as const satisfies readonly (readonly [string, Scroll])[];

/** What the keys of a screen that scrolls are, beside those of Pi's. */
export function scrollKey(data: string): Scroll | undefined {
  if (data === "k" || matchesKey(data, "up")) return { rows: -1 };
  if (data === "j" || matchesKey(data, "down")) return { rows: 1 };
  if (matchesKey(data, "ctrl+u")) return { pages: -0.5 };
  if (matchesKey(data, "ctrl+d")) return { pages: 0.5 };
  if (data === "g") return "start";
  if (data === "G") return "end";
  return undefined;
}

/** The hint for the keys that scroll whatever `j` and `k` do; the page keys are Pi's defaults. */
export const PAGE_HINT = "ctrl+u/d pgup/dn g/G scroll";
/** The hint where `j` and `k` scroll too. */
export const SCROLL_HINT = `j/k ${PAGE_HINT}`;

/** `by` as rows, where a page is `page` of them; an end stays one. */
export function scrollRows(by: Scroll, page: number): number | "start" | "end" {
  if (typeof by === "string") return by;
  if ("rows" in by) return by.rows;
  return Math.trunc(by.pages * Math.max(1, page)) || Math.sign(by.pages);
}

/** Scrolls a transcript that shows `height` rows; a page keeps two of them. */
export function scrollView(
  view: { scrollBy(rows: number): void; toStart(): void; follow(): void },
  by: Scroll,
  height: number,
): void {
  const rows = scrollRows(by, height - 2);
  if (rows === "start") view.toStart();
  else if (rows === "end") view.follow();
  else view.scrollBy(rows);
}

/**
 * Where a list's cursor goes from `selected` by `by`, a page being `page`
 * rows: it stops at the ends, and from a row that is gone it comes back at
 * the nearer end. Undefined only for an empty list.
 */
export function moveCursor<T>(
  ids: readonly T[],
  selected: T | undefined,
  by: Scroll,
  page: number,
): T | undefined {
  if (!ids.length) return undefined;
  const step = scrollRows(by, page);
  const cursor = selected === undefined ? -1 : ids.indexOf(selected);
  const next =
    step === "start"
      ? 0
      : step === "end"
        ? ids.length - 1
        : cursor < 0
          ? step > 0
            ? 0
            : ids.length - 1
          : Math.min(ids.length - 1, Math.max(0, cursor + step));
  return ids[next];
}
