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
 * gets it (`arrival`). A message is what was sent only when its text is
 * those very words, or what `core/mentions` made of them (`rewriting`): never
 * when they are merely in it. Where the same words wait more than once and not
 * with the same question, none of them had one, and all of them are used up:
 * saying it again works. In doubt there was no question.
 */

let showing: (() => string | undefined) | undefined;
/** How far each thing that a message may order had come as it was sent, by a name that whoever acts on it knows. */
export type Mark = ReadonlyMap<string, number>;
/** What each message is marked with as it reaches Pi, if this session marks any. */
let marking: (() => Mark | undefined) | undefined;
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
 * session a hub hosts, whose user reads another screen. What `marks` says as a
 * message reaches Pi goes with that message (`arrival`).
 */
export function showQuestion(
  asking: (() => string | undefined) | undefined,
  more = true,
  marks?: () => Mark | undefined,
): void {
  showing = asking;
  marking = marks;
  others = asking !== undefined && more;
  asked.clear();
  put.clear();
  untold.clear();
  sent.length = 0;
  handed = undefined;
  arrived.length = 0;
  entered = 0;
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

/**
 * How long a message of the user's is waited for once they sent it. Whatever
 * takes one so that no run comes of it, a handler of its own or a provider
 * without a login, tells nobody.
 */
const ON_ITS_WAY_MS = 60_000;
/** When the user last sent something that is to begin a run, until one has begun. */
let entered = 0;
const enter = (text: string) => {
  // A command is Pi's to run, and a shell line: no run comes of the words.
  if (!/^\s*[/!]/.test(text)) entered = Date.now();
};
/**
 * Whether a message of the user's is on its way to the model: Pi calls itself
 * idle until its run begins, and refuses the message where another run began
 * before that.
 */
export const onItsWay = (): boolean => Date.now() - entered < ON_ITS_WAY_MS;
/** A message of the user's is in the conversation, or a run is over. */
export function wentIn(): void {
  entered = 0;
}

/** What the user sent and Pi has not handed on yet, oldest first. */
const sent: Sent[] = [];

/**
 * Notes that the user sends `text` now, with `question` of the chat before
 * them, or with none. Right before it is given to Pi.
 */
export function sentWith(text: string, question: string | undefined): void {
  if (text.trim() === "") return;
  keep(sent, { text: text.trim(), question });
  enter(text);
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
  mark: Mark | undefined;
  /** What `core/mentions` made of it, which Pi hands on in its place. */
  as?: string;
})[] = [];

/**
 * Notes that `text` reaches Pi as a message, from `source`. A client's prompt
 * over RPC that nobody handed on was sent with what the chat shows now, and
 * what an extension sends as the user's with nothing. One that begins with a
 * NUL, which no keyboard types, is a request that an extension takes for
 * itself, as the hub's are: no message of the user's.
 */
export function arrive(text: string, source: string): void {
  // Words are what it is found by again: without any it has no question.
  if (text.trim() === "" || text.startsWith("\0")) return;
  // Whatever its first letter is: this one goes to the model.
  if (source !== "extension") entered = Date.now();
  const question =
    source === "extension"
      ? undefined
      : takeSent(text, source === "rpc" ? askedNow : undefined);
  keep(arrived, {
    text: text.trim(),
    question,
    at: Date.now(),
    mark: marking?.(),
  });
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
 * How the message of `text` that Pi made at `time` arrived: with which
 * question before the user, their own words, and its mark (`showQuestion`). It
 * is an arrival by then whose words it is, as they are or as `core/mentions`
 * left them, which is no other message's from then on. Undefined when nothing
 * that arrived is this text, as after a template or another extension made
 * another of it. It has no question when it was sent with none, and when what
 * arrived as this text, rewritten or not, does not all have the same.
 */
export function arrival(
  text: string,
  time: number,
):
  | { question: string | undefined; words: string; mark: Mark | undefined }
  | undefined {
  const made = text.trim();
  const is = (one: (typeof arrived)[number]) => (one.as ?? one.text) === made;
  const it = arrived.find((one) => one.at <= time && is(one));
  if (!it) return undefined;
  const { text: words, mark } = it;
  // Whichever of those it is: Pi hands them on in an order of its own.
  const { question } = take(arrived, is);
  return { question, words, mark };
}
