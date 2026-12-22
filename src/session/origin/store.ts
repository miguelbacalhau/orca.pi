/** One run of pi's agent, from what starts it until it settles. */
export interface Run {
  /** Whether the user asked for what the model is doing. */
  user: boolean;
}

/**
 * The run in progress; between runs, one nobody is behind. Written only by
 * this module: the wiring replaces it when a run ends. It is never
 * stored, so a new session instance starts with nobody behind it.
 */
export const origin: { run: Run } = { run: { user: false } };

/**
 * Whether the user is behind what the model does now: a prompt of theirs, or
 * one of the two below, that the model has not finished answering. What only
 * the user may start asks this where it starts.
 */
export function userBehind(): boolean {
  return origin.run.user;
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

/**
 * Taken before a tool asks the user something; the function it returns is
 * called when they answered, not when they dismissed it. It counts for the
 * run that asked: an answer that comes after its end is behind no other.
 */
export function expectAnswer(): () => void {
  const { run } = origin;
  return () => {
    run.user = true;
  };
}
