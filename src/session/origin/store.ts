/**
 * When the user asked for what the model is doing, if they did. Written only by
 * this module, and undefined between runs. It is never stored, so a new session
 * instance starts with nobody behind it.
 */
export const origin: { asked: number | undefined } = { asked: undefined };

/**
 * Whether the user is behind what the model does now: a prompt of theirs, or
 * a message sent for them, that the model has not finished answering. What
 * only the user may start asks this where it starts.
 */
export function userBehind(): boolean {
  return origin.asked !== undefined;
}

/**
 * When they wrote that message, or ran the command that sent it, which may have
 * waited for its turn since. Before everything when they are not behind it.
 */
export function userAsked(): number {
  return origin.asked ?? 0;
}

/** When each message sent for the user was asked for, by its `details`: pi passes them on as they are. */
const sent = new WeakMap<object, number>();

/**
 * Marks `message`, for `pi.sendMessage`, as sent for the user: by a command
 * they ran, at `asked`, to have the model do exactly what it says.
 */
export function fromUser<T extends { details: object }>(
  message: T,
  asked = Date.now(),
): T {
  sent.set(message.details, asked);
  return message;
}

/** When the user asked for `message`, if it is theirs: a prompt, or one that `fromUser` marked. */
export function askedAt(message: {
  role: string;
  timestamp: number;
  details?: unknown;
}): number | undefined {
  if (message.role === "user") return message.timestamp;
  return message.role === "custom" &&
    typeof message.details === "object" &&
    message.details !== null
    ? sent.get(message.details)
    : undefined;
}
