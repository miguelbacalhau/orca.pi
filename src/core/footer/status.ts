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
 * The key of the one status that says which version runs. The footer draws
 * none of its own session: only in a room, dim at the right end, that of
 * the room's session when it is another than this one's. It is the first
 * thing a narrow row leaves out.
 */
export const VERSION_STATUS = "version";
