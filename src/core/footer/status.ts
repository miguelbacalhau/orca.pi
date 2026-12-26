import type { ThemeColor } from "@earendil-works/pi-coding-agent";

/** What color an extension status's text draws in, or undefined for the default. */
export type StatusColor = (text: string) => ThemeColor | undefined;

const colors = new Map<string, StatusColor>();

/**
 * Colors the footer status under `key`. The footer strips every status's own
 * escapes, so an extension that wants its status in color says which here;
 * the footer asks `color` with the status's plain text on each render. The
 * registry lives as long as this module instance, so a wiring function calls
 * this again on every re-import.
 */
export function setStatusColor(key: string, color: StatusColor): void {
  colors.set(key, color);
}

/** The color `text`, the status under `key`, draws in. */
export function statusColor(key: string, text: string): ThemeColor {
  return colors.get(key)?.(text) ?? "muted";
}

/**
 * What the status `text` may say instead on a row too narrow for it, longest
 * first, each still true by itself; none when it has nothing shorter to say.
 */
export type StatusShorter = (text: string) => readonly string[];

const shorters = new Map<string, StatusShorter>();

/**
 * Lets the status under `key` give way on a narrow row. While it has
 * something shorter to say the footer draws it after the others. Where the row is too narrow, its text is
 * cut at the end, between two words, while that leaves a word more than the first of what
 * `shorter` returns for it, and then it says the longest of those that fits, the last
 * of them at the least: so its beginning is what stays longest, and it is
 * shortened before anything else on the row is cut. The status itself stays
 * the plain text its extension set. As with `setStatusColor`, a wiring
 * function calls this again on every re-import.
 */
export function setStatusShorter(key: string, shorter: StatusShorter): void {
  shorters.set(key, shorter);
}

/** What `text`, the status under `key`, may say instead; none or undefined for one that does not give way. */
export function shorterStatus(
  key: string,
  text: string,
): readonly string[] | undefined {
  return shorters.get(key)?.(text);
}

/**
 * The key of the one status that says which version runs. The footer draws
 * none of its own session: only in a room, dim at the right end, that of
 * the room's session when it is another than this one's. It is the first
 * thing a narrow row leaves out.
 */
export const VERSION_STATUS = "version";
