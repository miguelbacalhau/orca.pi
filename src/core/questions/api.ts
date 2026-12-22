/**
 * Questions over RPC: what a Pi in RPC mode tells its client about a question
 * beside Pi's own request for it. Pure: the types, the encoding, and the
 * reader a client uses. `core/modal` asks and writes; whoever drives the
 * child reads.
 *
 * Pi's `select`, `confirm` and `input` requests carry a title and options
 * and no more, and Pi says nothing when it stops waiting for one. The rest
 * goes over Pi's `setStatus`, the one fire-and-forget request that takes a
 * key of ours and still reaches the client while the session ends. Its text
 * is one `QuestionRecord` in JSON:
 *
 *     setStatus orca.pi/question {"v":1,"type":"asked","id":…,…}
 *     select | confirm | input   Pi's own request, always the very next record
 *     setStatus orca.pi/question (cleared)
 *     …
 *     setStatus orca.pi/question {"v":1,"type":"withdrawn","id":…,"reason":…}
 *     setStatus orca.pi/question (cleared)
 *
 * The three are written in one go, so nothing comes between them: that is
 * what pairs a question with its request, however many are open. The key is
 * cleared at once, so a client that draws statuses and knows nothing of this
 * is left with none.
 *
 * The answer goes to Pi's own request: the label of a choice for a `select`
 * (`cancelled` for none), `confirmed` for a `confirm`, whose choices are
 * Yes and No, and the text for an `input`. A question that was answered is
 * not withdrawn; an answer to one that was withdrawn has no effect.
 */

/** The version of the records below. A reader ignores any other. */
export const QUESTION_VERSION = 1;

/** The status key the records are sent under. */
export const QUESTION_STATUS = "orca.pi/question";

/** What is asked: how a client may word and place it. */
export type QuestionKind =
  /** A choice of no other kind. */
  | "pick"
  /** A decision on a document. */
  | "approval"
  /** What a build waits on: a ruling, or a stage's question. */
  | "ruling"
  /** The conversation's own closed question (`obj_ask`). */
  | "ask"
  /** How to stop a build. */
  | "stop"
  /** Yes or no. */
  | "confirm"
  /** A line of text. */
  | "input";

export interface QuestionChoice {
  label: string;
  description?: string;
}

/** The document a decision is about, in Markdown and in full. */
export interface QuestionDocument {
  title: string;
  text: string;
}

export interface Question {
  /** This question's own id; Pi's request has another. */
  id: string;
  kind: QuestionKind;
  /** The key of the objective it is about, when it is about one. */
  objective?: string;
  title: string;
  message?: string;
  document?: QuestionDocument;
  /** In the order the terminal lists them; none for an `input`. */
  choices?: QuestionChoice[];
  /** The label of the choice to select first, as the terminal does. */
  default?: string;
  /** What an empty `input` shows. */
  placeholder?: string;
}

/** Why a question is no longer asked. */
export type WithdrawalReason = "aborted" | "timeout" | "session-ended";

export type QuestionRecord =
  | ({ v: typeof QUESTION_VERSION; type: "asked" } & Question)
  | {
      v: typeof QUESTION_VERSION;
      type: "withdrawn";
      id: string;
      reason: WithdrawalReason;
    };

/** What a client learns from one record of the child's output. */
export type QuestionEvent =
  | {
      type: "asked";
      /** The id of Pi's request, which the answer names. */
      request: string;
      /** An `editor`, of which none is ours, is answered as an `input`. */
      method: "select" | "confirm" | "input" | "editor";
      /** Undefined for a dialog of another extension, or another version's. */
      question?: Question;
    }
  /** Names the question by its own id. */
  | { type: "withdrawn"; id: string; reason: WithdrawalReason };

/** The record in a status text; undefined when it is none of this version. */
function parse(text: unknown): QuestionRecord | undefined {
  if (typeof text !== "string") return undefined;
  try {
    const record = JSON.parse(text) as QuestionRecord | null;
    return record?.v === QUESTION_VERSION && typeof record.id === "string"
      ? record
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the questions out of a child's output: hand `read` every record of
 * it, parsed and in order. One reader per child process.
 */
export class QuestionReader {
  /** The question the last record announced: the next one is its request. */
  private announced: Question | undefined;

  read(record: unknown): QuestionEvent | undefined {
    const question = this.announced;
    this.announced = undefined;
    const r = record as Record<string, unknown> | null;
    if (r?.type !== "extension_ui_request") return undefined;
    const { method } = r;
    if (
      method === "select" ||
      method === "confirm" ||
      method === "input" ||
      method === "editor"
    ) {
      return {
        type: "asked",
        request: String(r.id),
        method,
        ...(question === undefined ? {} : { question }),
      };
    }
    if (method !== "setStatus" || r.statusKey !== QUESTION_STATUS)
      return undefined;
    const said = parse(r.statusText);
    if (said?.type === "asked") {
      const { v: _v, type: _type, ...asked } = said;
      this.announced = asked;
    } else if (said?.type === "withdrawn")
      return { type: "withdrawn", id: said.id, reason: said.reason };
    return undefined;
  }
}
