/**
 * The answers the user gives in Pi's own conversation to a question that waits
 * in its chat. A message is one only when it was sent while that very question
 * was before them: whoever takes what they send asks `askedNow` in that moment,
 * the key press or the arrival, and hands what it said on to `takenAsAnswer`
 * with the message, however much later that comes. Without a question then, it
 * is none.
 */
export interface Answers {
  /** The question that waits in the chat now, by its id. */
  asking(): string | undefined;
  /** Takes `text` when it answers `question` and that still waits. */
  take(text: string, question: string): boolean;
  /** Hears every message of the user's as they sent it: no skill, template or `@file` in it is expanded yet. */
  hear?(text: string): void;
}

let answers: Answers | undefined;

/** Has `next` say what waits and take the answers; undefined: nothing does. */
export function takeAnswers(next: Answers | undefined): void {
  answers = next;
}

export const heard = (text: string): void => answers?.hear?.(text);

export const askedNow = (): string | undefined => answers?.asking();

/** Whether `text`, sent with `question` before the user, was taken: it goes nowhere else then. */
export const takenAsAnswer = (
  text: string,
  question: string | undefined,
): boolean =>
  question !== undefined && (answers?.take(text, question) ?? false);
