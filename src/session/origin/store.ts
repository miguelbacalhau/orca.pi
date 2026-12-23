/**
 * Whether the user asked for what the model is doing. Written only by this
 * module, and false between runs. It is never stored, so a new session
 * instance starts with nobody behind it.
 */
export const origin = { user: false };

/**
 * Whether the user is behind what the model does now: a prompt of theirs, or
 * a message sent for them, that the model has not finished answering. What
 * only the user may start asks this where it starts.
 */
export function userBehind(): boolean {
  return origin.user;
}

/** The `details` of the messages sent for the user; pi passes them on as they are. */
const sent = new WeakSet<object>();

/**
 * Marks `message`, for `pi.sendMessage`, as sent for the user: by a command
 * they ran to have the model do exactly what it says.
 */
export function fromUser<T extends { details: object }>(message: T): T {
  sent.add(message.details);
  return message;
}

/** Whether `details` are those of a message `fromUser` marked. */
export const isFromUser = (details: unknown): boolean =>
  typeof details === "object" && details !== null && sent.has(details);
