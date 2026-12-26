import { AsyncLocalStorage } from "node:async_hooks";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import { errorMessage } from "../notice/api.ts";
import { withoutNotes } from "./note.ts";
import { modalRegistry } from "./registry.ts";
import type { Presents } from "./viewer.ts";

/**
 * The conversation the input talks to. Without a room it is Pi's own, the
 * hub's; in one it is the room's, which the editor draws over Pi's chat, with
 * a draft and a history of its own. Whoever hosts the other conversation makes
 * the room and decides what each line does there. That nothing typed reaches
 * the wrong one is decided here, by `Target`, and nowhere else.
 */

/** What a room keeps of its input: plain data, so it can outlive a reload. */
export interface RoomInput {
  draft: string;
  /** Oldest first. */
  history: string[];
}
/** How many lines of a room's history are kept. */
const HISTORY = 100;

export type RoomLevel = "info" | "warning" | "error";

/** What became of a line: taken, or refused with why. */
export type Sent = { refused: string } | undefined;

/**
 * What a room's session runs, for the right end of the footer, where the
 * hub's own is said outside one.
 */
export interface RoomRuns {
  /** Undefined when none is selected. */
  readonly model?: string | undefined;
  /** Undefined for a model that does not reason. */
  readonly thinking?: string | undefined;
  /** The context window's share in use; `percent` is null while unknown. */
  readonly context?: { readonly percent: number | null } | undefined;
}

export interface Room {
  readonly id: string;
  readonly input: RoomInput;
  /** Where it works, for the footer. */
  readonly place: { cwd: string; branch?: string };
  /**
   * What its session runs, as it is now; undefined until that is known, and
   * then the footer says nothing of it, never the hub's. Whoever changes it
   * asks for a frame (`renderRoom`).
   */
  readonly runs?: RoomRuns | undefined;
  /** What completes its input; Pi's own completes the hub's. */
  readonly autocomplete: AutocompleteProvider;
  /**
   * Takes what the user typed: a prompt, a `/` line, or a `!` line. A refused
   * one goes back into the input, or is dropped when it was not typed there.
   * What only the hub can do the room calls by itself, with what it parsed: no
   * line typed here is ever Pi's to read. `question` is what `asking` said as
   * the user sent it.
   */
  send(
    text: string,
    how: "prompt" | "followUp",
    question?: string,
  ): Sent | Promise<Sent>;
  /** The last question in its chat, by its id, whether or not it still waits. */
  asking?(): string | undefined;
  /**
   * Whether the rows it last drew had some of the entry that asks it: only
   * then is it before the user, unless the document beside the chat is.
   */
  drew?(): boolean;
  /** What there is to read in it, beside its chat (`viewer.ts`). */
  readonly presents?: Presents;
  /**
   * Does what the key of Pi's action `id` does here; undefined when it does
   * nothing here, which the user is told. A text it resolves with is put in
   * the input.
   */
  act(id: string): Promise<string | undefined> | undefined;
  /** What its extensions say in the footer, by key, in place of the hub's. */
  readonly statuses: ReadonlyMap<string, string>;
  /** Exactly the rows above the input, `height` of them. */
  render(width: number, height: number, theme: Theme): string[];
  /** Scrolls by rows, negative up, or to an end. */
  scroll(by: number | "start" | "end"): void;
  /** Shows a line the user must see. `hub`: it is the hub's, not the room's. */
  say(level: RoomLevel, text: string, hub: boolean): void;
}

let room: Room | undefined;
/** One stay in a room or the hub: what the user started in it belongs there. */
let stay: object = {};
/** How many keys the editor was given. */
let keys = 0;
/** What a key started: where the user was, and which key it was. */
interface Press {
  stay: object;
  key: number;
}
const listeners = new Set<() => void>();
const lineage = new AsyncLocalStorage<Press>();

/** The room the user is in; undefined in the hub. */
export function currentRoom(): Room | undefined {
  return room;
}

function move(next: Room | undefined): void {
  if (next === room) return;
  room = next;
  stay = {};
  for (const listener of [...listeners]) listener();
}
export function enterRoom(next: Room): void {
  move(next);
}
/** Back to the hub. It stops and answers nothing. */
export function leaveRoom(): void {
  move(undefined);
}
/** Hears of every move; returns how to stop that. */
export function onRoomChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Runs what a key pressed where the user is does. What one in a room asks and
 * says, however much later, is shown there while the user stays; everything
 * else is the hub's.
 */
export function inRoom<T>(run: () => T): T {
  return lineage.run(now(), run);
}
/** The room this code was started from by the user, who is still in it. */
export function askingRoom(): Room | undefined {
  return lineage.getStore()?.stay === stay ? room : undefined;
}

/** Counts a key the editor was given. */
export function keyPressed(): void {
  keys++;
}
/** Where the user is now, and the last key they pressed. */
export const now = (): Press => ({ stay, key: keys });
/** As it was when the command that runs was given. */
export const whenGiven = (): Press => lineage.getStore() ?? now();
/** Whether a key was pressed after `from`. */
export const typedSince = (from: Press): boolean => keys > from.key;
/**
 * Whether the user may be moved by what they asked for at `from`: they are
 * where they were, and typing nothing since. Every move but the one a key makes
 * at once asks this first: what they type would go to the wrong conversation.
 */
export const movable = (from: Press): boolean =>
  from.stay === stay &&
  !host?.covered() &&
  (host === undefined || host.atRest() || !typedSince(from));

/**
 * A conversation as the destination of what a key started in its input. It is
 * taken when the key is pressed: whatever comes of it later, a line that had to
 * be checked or a text to put back, goes there, wherever the user is by then.
 */
export interface Target {
  /**
   * Hands it a line; in the hub through `toHub`, by default Pi's own way, with
   * the question that its chat showed as the key was pressed. Resolves with
   * whether it was taken; if not, it said why.
   */
  deliver(
    text: string,
    how?: "prompt" | "followUp",
    toHub?: (text: string, question?: string) => void,
  ): Promise<boolean>;
}

/**
 * `to` as a target, the hub without one; `submit` is how that takes a line.
 * `question` was before the user when they sent it.
 */
export function targetOf(
  to: Room | undefined,
  submit: (text: string) => void,
  question?: string,
): Target {
  return {
    deliver(text, how = "prompt", toHub = submit) {
      if (to) return hand(to, text, how, question);
      toHub(text, question);
      return Promise.resolve(true);
    },
  };
}

async function hand(
  to: Room,
  text: string,
  how: "prompt" | "followUp",
  question: string | undefined,
): Promise<boolean> {
  try {
    const sent = await to.send(text, how, question);
    if (sent === undefined) return true;
    to.say("warning", sent.refused, false);
  } catch (error) {
    to.say("error", errorMessage(error), false);
  }
  return false;
}

/** Keeps `text` in the history of `input`, as an editor keeps its own. */
export function remember(input: RoomInput, text: string): void {
  input.history = [
    ...input.history.filter((line) => line !== text),
    text,
  ].slice(-HISTORY);
}

/** `text` in front of what is in the input already, as Pi puts back a queue. */
export const inFront = (text: string, draft: string): string =>
  [text, draft].filter((part) => part.trim() !== "").join("\n\n");

/** What the editor lends a room's owner; none before there is one. */
interface RoomHost {
  /** Puts `text` in the input of `to`, in front of the draft. */
  insert(to: Room, text: string): void;
  requestRender(): void;
  /** Whether nobody is typing: the editor is in normal mode. */
  atRest(): boolean;
  /** Whether a dialog or another program has the keys in its place. */
  covered(): boolean;
  /** Why Pi must not replace its editor now; see `inputBusy`. */
  busy(): string | undefined;
  reload(): void;
  /** Ends Pi now, as its own key for that does. */
  quit(): void;
  /** Shows the view of the mode `name`; false when it cannot now. */
  open(name: string): boolean;
}
let host: RoomHost | undefined;
/** The registry's way to a host's views, by the host it is of. */
const openers = new WeakMap<RoomHost, (name: string) => boolean>();
export function attachRoomHost(next: RoomHost): void {
  host = next;
  const open = (name: string) => next.open(name);
  openers.set(next, open);
  modalRegistry().open = open;
}
export function detachRoomHost(last: RoomHost): void {
  if (host === last) host = undefined;
  const registry = modalRegistry();
  if (registry.open === openers.get(last)) delete registry.open;
}
/** Puts `text` back in the input of `to`: to be sent again. */
export function giveBack(to: Room, text: string): void {
  const typed = withoutNotes(text);
  if (host) host.insert(to, typed);
  else to.input.draft = inFront(typed, to.input.draft);
}
/**
 * Why Pi must not replace its editor now, as a reload and another session do:
 * a room's paste or external editor is under way, and Pi would write what comes
 * of it to the editor it finds, whose text becomes the hub's.
 */
export const inputBusy = (): string | undefined => host?.busy();
/** Reloads Pi, as `/reload` in the hub does; returns why it cannot. */
export function reloadPi(): string | undefined {
  const busy = inputBusy();
  if (busy === undefined) host?.reload();
  return busy;
}
/**
 * Quits Pi at once, whatever runs, from the hub or a room: as `ctrl+d` on an
 * empty draft does. Returns whether an editor was there to do it.
 */
export function quitPi(): boolean {
  host?.quit();
  return host !== undefined;
}
/**
 * Opens the view of the mode `name` for the person at the terminal, as its
 * key in normal mode does: what a command that is typed bare does. Returns
 * whether it opened. It does not where there is no editor of ours (no
 * terminal), no such mode, a mode that does not heed the room the user is
 * in, a question or a dialog on screen, or a line half typed in the command
 * or shell line, which would be lost. A draft is kept, as under any view.
 * Only what the user typed may call it: no tool opens a view.
 */
export function openMode(name: string): boolean {
  // The editor of this load, else the one another load of the extension mounted.
  return (host?.open(name) ?? modalRegistry().open?.(name)) === true;
}
/** Asks for a frame: what a room draws changed. */
export function renderRoom(): void {
  host?.requestRender();
}
