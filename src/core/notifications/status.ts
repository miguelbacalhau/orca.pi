import { type FooterStatus, footerStatus, type Listed } from "./list.ts";
import { notifications } from "./registry.ts";

/** The key of the one status that says what waits for the user. */
export const NOTIFICATIONS_STATUS = "notifications";

/** The status of the list it was worked out for. */
let current: { of: readonly Listed[]; status: FooterStatus | undefined } = {
  of: [],
  status: undefined,
};

function status(): FooterStatus | undefined {
  const list = notifications();
  if (current.of !== list) current = { of: list, status: footerStatus(list) };
  return current.status;
}

/**
 * What the footer says of the list now, for whoever sets or draws that
 * status: the wiring here, and a room, which has statuses of its own.
 * Undefined while nothing waits.
 */
export function notificationStatus(): string | undefined {
  return status()?.text;
}

/** What is known of the status `text`: only of the very one the list has now. */
export function statusOf(text: string): FooterStatus | undefined {
  const now = status();
  return text === now?.text ? now : undefined;
}
