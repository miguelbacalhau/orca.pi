/**
 * The footer's sibling-facing surface: an extension's status keeps its color
 * through here, since the footer draws every status as plain text, and the
 * status under `VERSION_STATUS` is drawn at the right end.
 */
export {
  type StatusColor,
  setStatusColor,
  VERSION_STATUS,
} from "./status.ts";
