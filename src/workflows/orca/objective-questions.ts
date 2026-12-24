import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type DocumentData, postDocument } from "./approval.ts";

/**
 * The questions an objective puts to the user in its chat. One is an entry in
 * the conversation, which ends with numbered options, and it waits while the
 * input stays the user's: they answer by a message that starts with an option's
 * number, and any other message is ordinary conversation.
 *
 * That answer never goes through the model. Only a question without options, of
 * an agent that builds, is answered in the user's own words: that is
 * conversation, and the model says when they did (`pass`). What they said is
 * what was heard while it waited (`hear`), and the model's own reading of it
 * only goes beside that.
 *
 * A message is an answer only when it was
 * sent while that very question was in the chat before the user, so its id goes
 * with the message from that moment on: in Pi's own conversation by
 * `core/answers`, from an objective's room by the hub (`Room.asking`,
 * `HubRequest`). What Pi delivers later, a prompt it had queued, is never looked
 * at.
 *
 * What waits is kept here only while the session lives. Whoever asks keeps the
 * question in a record, asks again from it, and journals the answer before it
 * acts on it, and then what came of it: an answer without that still waits.
 */
export interface ChatQuestion {
  /** It stays the same for as long as the question waits, over every session. */
  id: string;
  /** What is asked, in a line. */
  title: string;
  /** What there is to know for it, where the title does not say it all. */
  message?: string;
  /** What each number stands for, from 1; none when only the user's words answer it. */
  options: string[];
}

export interface ChatAnswer {
  /** The option's number. */
  option: number;
  /** The whole message, as it was typed. */
  words: string;
}
/** What was said to a question: an answer by number, or the user's words, or that they decide later. */
export type ChatReply =
  | ChatAnswer
  | {
      option?: undefined;
      /** All that they wrote since it was asked. */
      words: string;
      /** What the model takes that to mean, where it says more. */
      reading?: string;
      later?: boolean;
    };

/** An answer in the user's words, for whoever goes by it: those first, and the reading as no more than one. */
export const saidLine = (reply: ChatReply): string =>
  reply.option === undefined && reply.reading !== undefined
    ? `The user wrote: ${JSON.stringify(reply.words)}. That binds. The conversation reads it as: ${JSON.stringify(reply.reading)}`
    : reply.words;

/**
 * The answer that `text` is to a question with `options`: one of their numbers
 * alone, or first and then a blank. So "1.5", "1st" and the "1." of a list of
 * changes are no answer.
 */
export function readAnswer(
  text: string,
  options: readonly string[],
): ChatAnswer | undefined {
  const words = text.trim();
  const option = Number(/^([1-9]\d*)(?:[.)]?$|\s)/.exec(words)?.[1]);
  return option <= options.length ? { option, words } : undefined;
}

/** What was recorded, for the chat: `2 just save it`, and the words that were more. */
export const answerLine = (
  { title, options }: Pick<ChatQuestion, "title" | "options">,
  reply: ChatReply,
): string => {
  const { option, words } = reply;
  const said =
    option === undefined
      ? reply.later
        ? "decide later"
        : `${words}${reply.reading === undefined ? "" : `\nPassed on with it, as what that means: ${reply.reading}`}`
      : `${option} ${options[option - 1]}${/\s/.test(words) ? `\n${words}` : ""}`;
  return `Your answer to “${title}”: ${said}`;
};

/** Short options in one line, and what the user may write instead of a number. */
export const choiceLine = (
  { title, options }: ChatQuestion,
  otherwise: string,
): string =>
  `**${title}** Write ${options.map((option, i) => `\`${i + 1}\` ${option}`).join(", ")}, or ${otherwise}.`;

/** The options of a build that waits, one under the other, and how to answer. */
export const choiceList = ({ options }: ChatQuestion): string =>
  options.length
    ? `${options.map((option, i) => `${i + 1}. ${option}`).join("\n")}\n\nWrite the number, and after it the reason where one is asked for, as in \`2 because it was red before\`. Anything else is conversation, and decides nothing.`
    : "Answer in your own words, or say that you want to decide later, which stops the build.";

/** Puts `question` in the chat under `document`, whose summary and whole both end with `choices`. */
export function postQuestion(
  pi: Pick<ExtensionAPI, "appendEntry">,
  { id }: ChatQuestion,
  document: Pick<DocumentData, "title" | "summary" | "details">,
  choices: string,
): void {
  const ending = (text: string) => `${text.trimEnd()}\n\n${choices}\n`;
  postDocument(pi, {
    title: document.title,
    summary: ending(document.summary),
    ...(document.details === undefined
      ? {}
      : { details: ending(document.details) }),
    source: "objective",
    question: id,
  });
}

interface Waiting {
  question: ChatQuestion;
  /** What the user wrote since it was asked here. */
  said: string[];
  take(reply: ChatReply): void;
  /** Whether an answer still lacks something, which it then said. */
  lacks?(answer: ChatAnswer): boolean;
}

/** The questions that wait in one session, at most one of each objective. */
export class ChatQuestions {
  private readonly waiting = new Map<string, Waiting>();

  /** `changed` hears that another question waits, or none any more. */
  constructor(private readonly changed: () => void) {}

  /** What waits for objective `key`. */
  of(key: string): ChatQuestion | undefined {
    return this.waiting.get(key)?.question;
  }

  /** Has `question` wait, in place of any other; `take` gets the one answer to it. */
  ask(
    key: string,
    question: ChatQuestion,
    take: (answer: ChatAnswer) => void,
  ): void {
    this.put(key, { question, said: [], take: take as Waiting["take"] });
  }

  /** The same for one that somebody waits for here, for as long as `signal` lets them. */
  async wait(
    key: string,
    question: ChatQuestion,
    signal: AbortSignal,
    lacks?: Waiting["lacks"],
  ): Promise<ChatReply> {
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<ChatReply>();
    const end = () => reject(signal.reason);
    signal.addEventListener("abort", end, { once: true });
    this.put(key, { question, said: [], take: resolve, lacks });
    try {
      return await promise;
    } finally {
      signal.removeEventListener("abort", end);
      if (this.of(key) === question) this.withdraw(key);
    }
  }

  private put(key: string, one: Waiting): void {
    this.waiting.set(key, one);
    this.changed();
  }

  withdraw(key: string): void {
    if (this.waiting.delete(key)) this.changed();
  }

  /**
   * Takes `text`, which the user sent with question `id` before them, when that
   * waits for objective `key` and this answers it. It waits no more at once: the
   * next message is not another answer to it. One that lacks something is taken
   * too, and the question waits on.
   */
  answer(key: string, text: string, id: string): boolean {
    const one = this.waiting.get(key);
    if (one?.question.id !== id) return false;
    const answer = readAnswer(text, one.question.options);
    if (!answer) return false;
    if (one.lacks?.(answer)) return true;
    this.take(key, one, answer);
    return true;
  }

  /** Notes what the user wrote while a question without options waits for objective `key`: it goes with that. */
  hear(key: string, text: string): void {
    const one = this.waiting.get(key);
    if (one?.question.options.length === 0 && text.trim() !== "")
      one.said.push(text.trim());
  }

  /**
   * Takes what the user wrote since question `id`, which has no options, was
   * asked, as the model says that it answers it: `reply` is what the model makes
   * of their words. Throws when it may not.
   */
  pass(
    key: string,
    id: string,
    reply: { reading?: string; later?: boolean },
  ): void {
    const one = this.waiting.get(key);
    if (one?.question.id !== id)
      throw new Error(
        "Not recorded: that question does not wait any more. `asked` in obj_context has the one that does",
      );
    if (one.question.options.length)
      throw new Error(
        "Not recorded: only the user answers this one, by a message of theirs that starts with an option's number. Say so, and call nothing for it",
      );
    const words = one.said.join("\n\n");
    if (words === "")
      throw new Error(
        "Not recorded: the user wrote nothing here since this was asked. Wait for their answer",
      );
    const { reading, later } = reply;
    this.take(key, one, {
      words,
      ...(reading === undefined || reading === words ? {} : { reading }),
      ...(later ? { later } : {}),
    });
  }

  private take(key: string, one: Waiting, reply: ChatReply): void {
    this.waiting.delete(key);
    // First, so that nobody takes the session for idle in between.
    one.take(reply);
    this.changed();
  }
}
