/**
 * What waits for the user, from whoever has something: one list, which the
 * footer says in one status and the `n` mode shows. A source registers
 * itself; nothing here knows what a notification is about.
 */
export {
  age,
  type FooterStatus,
  footerStatus,
  type Listed,
  listed,
  type Notification,
  type NotificationSource,
  URGENCY,
  type Urgency,
} from "./list.ts";
export {
  followNotifications,
  notifications,
  refreshNotifications,
  registerSource,
  selectIn,
  takeSelection,
} from "./registry.ts";
export { NOTIFICATIONS_STATUS, notificationStatus } from "./status.ts";
