import type { DocumentData, DocumentSource } from "./approval.ts";

/**
 * The questions that are put to the user in a chat: an objective's, and in
 * Pi's own conversation the repository's too (the doctor's, by `ask` of
 * `core/answers`, which says which of several is before the user). One is an entry in
 * the conversation, and it waits while the input stays the user's: what they
 * write is an ordinary message, which the model reads, and a tool of the
 * model's acts on it when it is their answer.
 *
 * That tool takes their word for an answer only when the message was sent
 * while that very question was in the chat before them, so its id goes with
 * the message from that moment on: in Pi's own conversation by `core/answers`,
 * from an objective's room by the hub (`Room.asking`, `HubRequest`), and
 * `session/origin` says which the model answers now (`userSaw`).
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
}

/** What `document` is in the chat as the question it asks with `asks`: its summary and its whole both end with that. */
export function asQuestion(
  { id }: ChatQuestion,
  document: Pick<DocumentData, "title" | "summary" | "details">,
  asks: string,
  /** Whose question it is: an objective's, or the repository's. */
  source: DocumentSource = "objective",
): DocumentData {
  const ending = (text: string) => `${text.trimEnd()}\n\n${asks}\n`;
  return {
    title: document.title,
    summary: ending(document.summary),
    ...(document.details === undefined
      ? {}
      : { details: ending(document.details) }),
    source,
    question: id,
  };
}

/** The questions that wait in one session, at most one of each objective. */
export class ChatQuestions {
  private readonly waiting = new Map<string, ChatQuestion>();

  /** `changed` hears that another question waits, or none any more. */
  constructor(private readonly changed: () => void) {}

  /** What waits for objective `key`. */
  of(key: string): ChatQuestion | undefined {
    return this.waiting.get(key);
  }

  /** Has `question` wait, in place of any other. */
  ask(key: string, question: ChatQuestion): void {
    this.waiting.set(key, question);
    this.changed();
  }

  withdraw(key: string): void {
    if (this.waiting.delete(key)) this.changed();
  }
}
