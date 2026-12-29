import { randomUUID } from "node:crypto";
import { arrival, type Mark } from "../../core/answers/api.ts";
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
  message: string | undefined;
  mark: Mark | undefined;
  saw: Seen | undefined;
  said: string | undefined;
} = {
  asked: undefined,
  message: undefined,
  mark: undefined,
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

/** Which message of theirs that is, by an id no other one has; undefined when they are not behind it. */
export function userMessage(): string | undefined {
  return origin.message;
}

/** What it was marked with as they sent it (`showQuestion` of `core/answers`), where that is known. */
export function userMark(): Mark | undefined {
  return origin.mark;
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
  const command = typed ? undefined : sentAs(message.details);
  const said = typed ? wordsOf(message.content) : command?.words;
  const came = typed ? arrival(said ?? "", message.timestamp) : undefined;
  const { question, words = "" } = came ?? {};
  origin.asked = asked;
  origin.message = randomUUID();
  origin.said = said;
  origin.mark = typed ? came?.mark : command?.mark;
  origin.saw = question === undefined ? undefined : { question, words };
}

/** Nobody is behind what comes next. */
export function nobody(): void {
  origin.asked = undefined;
  origin.message = undefined;
  origin.mark = undefined;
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

/** A command that sends a message for the user: when they ran it, and what it is marked with, if anything (`userMark`). */
export interface Ran {
  asked: number;
  words: string;
  mark?: Mark;
}
/** The command behind each message sent for the user, by its `details`: pi passes them on as they are. */
const sent = new WeakMap<object, Ran>();
const sentAs = (details: unknown): Ran | undefined =>
  typeof details === "object" && details !== null
    ? sent.get(details)
    : undefined;

/**
 * Marks `message`, for `pi.sendMessage`, as sent for the user: by a command
 * they ran, as `ran` says, to have the model do exactly what it says. `words`
 * is the command as they gave it.
 */
export function fromUser<T extends { details: object }>(
  message: T,
  ran: Ran,
): T {
  sent.set(message.details, ran);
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
  return message.role === "custom" ? sentAs(message.details)?.asked : undefined;
}
