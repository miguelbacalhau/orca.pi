import { questionBefore } from "../../core/answers/api.ts";
import { onlyDiscusses } from "../../core/modal/api.ts";

/** A question in the chat, and the message the user sent with it before them. */
export interface Seen {
  question: string;
  /** What they wrote, as they sent it. */
  words: string;
}

/**
 * When the user asked for what the model is doing, if they did, and what
 * their message was sent with. Written only by this module, and undefined
 * between runs. It is never stored, so a new session instance starts with
 * nobody behind it.
 */
export const origin: {
  asked: number | undefined;
  saw: Seen | undefined;
  said: string | undefined;
} = {
  asked: undefined,
  saw: undefined,
  said: undefined,
};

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

/**
 * The question that was in the chat before the user as they sent the message
 * the model answers now, with their words: the last of theirs, whatever came
 * before it. None when that was sent for them, or with no question to be seen.
 */
export function userSaw(): Seen | undefined {
  return origin.saw;
}

/**
 * The user's own words in the message the model answers now, which may order
 * something: undefined when they are not behind it, and when that message was
 * sent from Discuss mode, which orders nothing. That they do order it is for
 * the model to read; that they are the user's is for nobody else to say.
 */
export function userOrder(): string | undefined {
  const { asked, saw, said = "" } = origin;
  if (asked === undefined || onlyDiscusses(said)) return undefined;
  return (saw?.words ?? said).trim() || "(a message without text)";
}

/** Takes `message` for what the model answers, when it is the user's. */
export function begin(message: Parameters<typeof askedAt>[0]): void {
  const asked = askedAt(message);
  if (asked === undefined) return;
  const typed = message.role === "user";
  origin.asked = asked;
  origin.said = typed ? wordsOf(message.content) : sentAs(message.details);
  origin.saw = typed
    ? questionBefore(origin.said ?? "", message.timestamp)
    : undefined;
}

/** Nobody is behind what comes next. */
export function nobody(): void {
  origin.asked = undefined;
  origin.saw = undefined;
  origin.said = undefined;
}

/** The text of a message's `content`. */
const wordsOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part: { type?: string; text?: string }) =>
            part.type === "text" ? (part.text ?? "") : "",
          )
          .join("\n")
      : "";

/** When each message sent for the user was asked for, and by which words, by its `details`: pi passes them on as they are. */
const sent = new WeakMap<object, { asked: number; words: string }>();
const sentAs = (details: unknown): string | undefined =>
  typeof details === "object" && details !== null
    ? sent.get(details)?.words
    : undefined;

/**
 * Marks `message`, for `pi.sendMessage`, as sent for the user: by a command
 * they ran, at `asked`, to have the model do exactly what it says. `words` is
 * the command as they gave it.
 */
export function fromUser<T extends { details: object }>(
  message: T,
  words: string,
  asked = Date.now(),
): T {
  sent.set(message.details, { asked, words });
  return message;
}

/** When the user asked for `message`, if it is theirs: a prompt, or one that `fromUser` marked. */
export function askedAt(message: {
  role: string;
  timestamp: number;
  content?: unknown;
  details?: unknown;
}): number | undefined {
  if (message.role === "user") return message.timestamp;
  return message.role === "custom" &&
    typeof message.details === "object" &&
    message.details !== null
    ? sent.get(message.details)?.asked
    : undefined;
}
