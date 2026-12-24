import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type DocumentData, postDocument } from "./approval.ts";

/**
 * The questions an objective puts to the user in its chat. One is an entry in
 * the conversation, which ends with numbered options, and it waits while the
 * input stays the user's: they answer by a message that starts with an option's
 * number, and any other message is ordinary conversation.
 *
 * That answer never goes through the model. A message is one only when it was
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
  /** What each number stands for, from 1. */
  options: string[];
}

export interface ChatAnswer {
  /** The option's number. */
  option: number;
  /** The whole message, as it was typed. */
  words: string;
}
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
  { option, words }: ChatAnswer,
): string =>
  `Your answer to “${title}”: ${option} ${options[option - 1]}${/\s/.test(words) ? `\n${words}` : ""}`;

/** Short options in one line, and what the user may write instead of a number. */
export const choiceLine = (
  { title, options }: ChatQuestion,
  otherwise: string,
): string =>
  `**${title}** Write ${options.map((option, i) => `\`${i + 1}\` ${option}`).join(", ")}, or ${otherwise}.`;

/** The options of a build that waits, one under the other, and how to answer. */
export const choiceList = ({ options }: ChatQuestion): string =>
  `${options.map((option, i) => `${i + 1}. ${option}`).join("\n")}\n\nWrite the number, and after it the reason where one is asked for, as in \`2 because it was red before\`. Anything else is conversation, and decides nothing.`;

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
  take(answer: ChatAnswer): void;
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
    this.put(key, { question, take });
  }

  /** The same for one that somebody waits for here, for as long as `signal` lets them. */
  async wait(
    key: string,
    question: ChatQuestion,
    signal: AbortSignal,
  ): Promise<ChatAnswer> {
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<ChatAnswer>();
    const end = () => reject(signal.reason);
    signal.addEventListener("abort", end, { once: true });
    this.put(key, { question, take: resolve });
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
   * next message is not another answer to it.
   */
  answer(key: string, text: string, id: string): boolean {
    const one = this.waiting.get(key);
    if (one?.question.id !== id) return false;
    const answer = readAnswer(text, one.question.options);
    if (!answer) return false;
    this.waiting.delete(key);
    // First, so that nobody takes the session for idle in between.
    one.take(answer);
    this.changed();
    return true;
  }
}
