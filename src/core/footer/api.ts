/**
 * The footer's sibling-facing surface. The footer draws every status as
 * plain text, so an extension says here which color its status keeps
 * (`setStatusColor`) and what it may say instead on a narrow row
 * (`setStatusShorter`). The status under `VERSION_STATUS` is drawn only
 * where a room's differs.
 */
export {
  type StatusColor,
  type StatusShorter,
  setStatusColor,
  setStatusShorter,
  VERSION_STATUS,
} from "./status.ts";
