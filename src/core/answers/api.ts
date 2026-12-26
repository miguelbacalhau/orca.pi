/**
 * Which question the user had before them as they sent something: one that
 * waits in the chat of Pi's own conversation, by its id. Nothing here reads
 * what they wrote. Whoever acts on their word, as the approval of a plan is,
 * asks whether it was sent while that very question was in the chat.
 *
 * That is known where they send it: at the key press (the modal editor), in
 * the objective's room of a hub, which hands it on, or as a client's prompt
 * arrives over RPC. `sentWith` notes it there, with what they sent. Pi takes
 * its time to hand a message on, and tells nobody which one it then is, so it
 * is found again by its text: as it reaches Pi (`arrive`), and as the model
 * gets it (`questionBefore`). A message is what was sent only when its text is
 * those very words, or what `core/mentions` made of them (`rewriting`): never
 * when they are merely in it. Where the same words wait more than once and not
 * with the same question, none of them had one, and all of them are used up:
 * saying it again works. In doubt there was no question.
 */

let showing: (() => string | undefined) | undefined;
/** Whether this session's chat shows what else is asked (`ask`). */
let others = false;
/** What else waits in the chat: a repository's questions, by id. */
const asked = new Set<string>();
/** When each question was last put in the chat, by id. */
const put = new Map<string, number>();
/** What the model has not been told yet of a question that waits, by id. */
const untold = new Map<string, string>();

/**
 * Has `asking` say which question the chat shows now, and forgets all that was
 * sent and whatever else waited (`ask`): a session begins. Undefined: none
 * does. Without `more` the chat shows only what `asking` says, as that of a
 * session a hub hosts, whose user reads another screen.
 */
export function showQuestion(
  asking: (() => string | undefined) | undefined,
  more = true,
): void {
  showing = asking;
  others = asking !== undefined && more;
  asked.clear();
  put.clear();
  untold.clear();
  sent.length = 0;
  handed = undefined;
  arrived.length = 0;
}

/**
 * Has question `id` wait in the chat beside what `showQuestion` says, put
 * there at `at`: one of the repository's, which no objective asks. Whoever
 * asks keeps its record and asks again from that as a session begins.
 *
 * The model does not read the chat's entries: `tells` is what it hears of the
 * question, once, with the next message that is put to it (`toTell`), and
 * never by a turn of its own. Only while the question still waits: one that
 * was withdrawn or replaced before then is never told.
 */
export function ask(id: string, at = Date.now(), tells?: string): void {
  asked.add(id);
  put.set(id, at);
  if (tells !== undefined) untold.set(id, tells);
}

/** What the model is to hear of the questions that wait, each once: taken as it is read. */
export function toTell(): string[] {
  const told = [...untold.values()];
  untold.clear();
  return told;
}

/** Notes that question `id`, which `showQuestion` tells of, was put in the chat at `at`. */
export function posted(id: string, at = Date.now()): void {
  put.set(id, at);
}

/** Question `id` waits no more. */
export function withdraw(id: string): void {
  asked.delete(id);
  put.delete(id);
  untold.delete(id);
}

/**
 * The question that waits in the chat now, by its id. Where several wait it
 * is the one that was put there last, which is what the user has before them
 * as they write. Two of which neither is known to be the later are a doubt:
 * then none is it, and nothing is approved.
 */
export function askedNow(): string | undefined {
  const own = showing?.();
  const ids = [
    ...(own === undefined ? [] : [own]),
    ...(others ? [...asked].filter((id) => id !== own) : []),
  ];
  if (ids.length < 2) return ids[0];
  const [last, before] = ids
    .map((id) => ({ id, at: put.get(id) ?? 0 }))
    .sort((a, b) => b.at - a.at);
  return last.at > before.at ? last.id : undefined;
}

/** How many of each are kept: what is older reached Pi long ago, or never will. */
const KEPT = 64;
const keep = <T>(list: T[], one: T): void => {
  list.push(one);
  if (list.length > KEPT) list.shift();
};

interface Sent {
  text: string;
  question: string | undefined;
}

/**
 * Takes the one of `list` that `is` it: that one alone, whatever else waits
 * there. When several are it and do not have the same question, nobody can
 * tell which this is: all of them go, and it had none.
 */
function take<T extends Sent>(
  list: T[],
  is: (one: T) => boolean,
): { found: boolean; question?: string } {
  const all = list.filter(is);
  const [first] = all;
  if (!first) return { found: false };
  const agree = all.every((one) => one.question === first.question);
  for (const one of agree ? [first] : all) list.splice(list.indexOf(one), 1);
  return { found: true, ...(agree ? { question: first.question } : {}) };
}

/** What the user sent and Pi has not handed on yet, oldest first. */
const sent: Sent[] = [];

/**
 * Notes that the user sends `text` now, with `question` of the chat before
 * them, or with none. Right before it is given to Pi.
 */
export function sentWith(text: string, question: string | undefined): void {
  if (text.trim() !== "") keep(sent, { text: text.trim(), question });
}

/** What a hub handed on for the user, in a session it hosts. */
let handed: Sent | undefined;

/**
 * Notes that the user of a hub sends `text` now, with `question` of this
 * session's chat before them, or with none: those words, when they reach Pi
 * next. It holds until they do or the hub hands on something else, which it
 * does before whatever it sends after words that did not arrive.
 */
export function handOn(text: string, question: string | undefined): void {
  handed = { text: text.trim(), question };
}

/**
 * The question `text` was sent with, once. `otherwise` is asked when nobody
 * noted that it was sent.
 */
export function takeSent(
  text: string,
  otherwise: () => string | undefined = () => undefined,
): string | undefined {
  const words = text.trim();
  if (handed?.text === words) {
    const { question } = handed;
    handed = undefined;
    return question;
  }
  const { found, question } = take(sent, (one) => one.text === words);
  return found ? question : otherwise();
}

/** What reached Pi as a message, oldest first. */
const arrived: (Sent & {
  at: number;
  /** What `core/mentions` made of it, which Pi hands on in its place. */
  as?: string;
})[] = [];

/**
 * Notes that `text` reaches Pi as a message, from `source`. A client's prompt
 * over RPC that nobody handed on was sent with what the chat shows now, and
 * what an extension sends as the user's with nothing.
 */
export function arrive(text: string, source: string): void {
  // Words are what it is found by again: without any it has no question.
  if (text.trim() === "") return;
  const question =
    source === "extension"
      ? undefined
      : takeSent(text, source === "rpc" ? askedNow : undefined);
  keep(arrived, { text: text.trim(), question, at: Date.now() });
}

/** The arrivals whose rewriting is under way or done. */
const bound = new WeakSet<object>();

/**
 * For `core/mentions`, which hands Pi another text in the place of `text`:
 * the one rewriting whose result is still that submission. Asked as its input
 * is handled, before anything is awaited: it is of the last arrival with those
 * very words that no rewriting has yet, whatever else arrived with it. What it
 * returns then notes what it made.
 */
export function rewriting(text: string): (to: string) => void {
  const one = arrived.findLast(
    (one) => one.text === text.trim() && !bound.has(one),
  );
  if (!one) return () => {};
  bound.add(one);
  return (to) => {
    one.as = to.trim();
  };
}

/**
 * The question that was before the user as they sent the message of `text`
 * that Pi made at `time`, and their own words: an arrival by then whose words
 * it is, as they are or as `core/mentions` left them, which is no other
 * message's from then on. Undefined when it had no question, when nothing
 * that arrived is this text, as after a template or another extension made
 * another of it, and when what arrived as this text, rewritten or not, does
 * not all have the same question.
 */
export function questionBefore(
  text: string,
  time: number,
): { question: string; words: string } | undefined {
  const made = text.trim();
  const is = (one: (typeof arrived)[number]) => (one.as ?? one.text) === made;
  const it = arrived.find((one) => one.at <= time && is(one));
  if (!it) return undefined;
  const words = it.text;
  // Whichever of those it is: Pi hands them on in an order of its own.
  const { question } = take(arrived, is);
  return question === undefined ? undefined : { question, words };
}
