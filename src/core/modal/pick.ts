import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  Key,
  matchesKey,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  QUESTION_STATUS,
  QUESTION_VERSION,
  type Question,
  type QuestionDocument,
  type QuestionKind,
  type QuestionRecord,
  type WithdrawalReason,
} from "../questions/api.ts";
import { ONE_DARK } from "../theme/api.ts";
import { modeByName } from "./registry.ts";
import { askingRoom, currentRoom, leaveRoom } from "./room.ts";
import type { ModeDefinition } from "./types.ts";

/** The built-in mode a pending pick holds the input in. */
export const PICK = "pick";

/** One option of a pick: its label is what the pick resolves to. */
export interface PickChoice {
  label: string;
  description?: string;
}

export interface PickRequest {
  /** The question, on the first row of the input. */
  title: string;
  /** Lines shown under the title, inside the input, before deciding. */
  message?: string;
  choices: PickChoice[];
  /** Index of the choice selected first; the first otherwise. */
  initial?: number;
  /** Aborting it resolves the pick as cancelled. */
  signal?: AbortSignal;
  /** What is asked, for a client over RPC; a plain `pick` otherwise. */
  kind?: QuestionKind;
  /** The key of the objective it is about. */
  objective?: string;
  /**
   * The document to decide on. Only a client over RPC gets it from here: in
   * the terminal it is in the chat.
   */
  document?: QuestionDocument;
  /** Withdraws it once this settles: what it is about is over. */
  until?: Promise<unknown>;
  /** Called when it resolves without the user: on abort, or the session's end. */
  onWithdraw?(): void;
  /**
   * The id of the room whose conversation asks: it waits until the user is
   * there, and Esc goes out to the hub and leaves it waiting. Otherwise the
   * hub asks, or the room the user asked for it from.
   */
  room?: string;
}

/** A pick waiting in the queue, and the way to resolve it. */
interface Pending {
  request: Pick<
    PickRequest,
    "title" | "message" | "choices" | "signal" | "room"
  >;
  selected: number;
  /** The id of the room it is asked in; undefined for the hub. */
  room?: string;
  /** With a `reason` it is withdrawn, not answered. */
  settle(choice: string | undefined, reason?: WithdrawalReason): void;
}

/**
 * What the editor lends the queue: the way into pick mode and back out.
 * `open` remembers the mode it leaves; `close` returns to it.
 */
export interface PickHost {
  /** False when it cannot now; `syncPicks` is called once it can. */
  open(): boolean;
  close(): void;
  requestRender(): void;
}

interface PickState {
  queue: Pending[];
  /** Withdraws each question open in one of pi's own dialogs, as its session ends. */
  dialogs?: Set<() => void>;
  host: PickHost | undefined;
  /** The pick on screen. */
  shown?: Pending;
  /** Until then a key counts as typed before it was read. */
  guardUntil?: number;
  /** The UIs of sessions that ended: each session has its own object. */
  ended?: WeakSet<object>;
}

/**
 * Anchored on `globalThis` for the same reason the registry is: the module
 * that asks — a workflow, a mode, a demo harness — may sit in another load
 * graph than the editor that answers.
 */
const STATE_KEY = Symbol.for("orca.pi/modal-picks");

function state(): PickState {
  const holder = globalThis as Record<symbol, PickState | undefined>;
  let picks = holder[STATE_KEY];
  if (picks === undefined) {
    picks = { queue: [], host: undefined };
    holder[STATE_KEY] = picks;
  }
  return picks;
}

/**
 * How long the user has to have paused before a question takes a key, and how
 * long one in a chat has to be on screen before what they send answers it.
 */
export const GUARD_MS = 350;

/**
 * Starts that pause anew. It counts only while the question is on screen and
 * the editor has the keys, so this is called whenever that begins: the question
 * comes up, the editor gets the focus back, or Pi the terminal.
 */
export function guardPick(): void {
  state().guardUntil = Date.now() + GUARD_MS;
}
/**
 * Whether the pick on screen takes the key that was just pressed, whatever key
 * it is. It does once the user has paused since it came up; until then they
 * are still typing for what was there before, and this key says so again.
 */
export function pickTakesKeys(): boolean {
  if (Date.now() >= (state().guardUntil ?? 0)) return true;
  guardPick();
  return false;
}

/** What is asked where the user is, oldest first: the others wait. */
function here(): Pending[] {
  const at = currentRoom()?.id;
  return state().queue.filter((pending) => pending.room === at);
}

/** The pick the input shows: the oldest still waiting. */
function current(): Pending | undefined {
  return here()[0];
}

/** Whether the pick on screen is the one asked with `signal`. */
export const pickShown = (signal: AbortSignal): boolean =>
  current()?.request.signal === signal;

/**
 * Whether a question of this session waits for the user: a pick, or any
 * question over RPC. A room's questions are another session's.
 */
export function pickPending(): boolean {
  return hubPickWaits();
}
export function hubPickWaits(): boolean {
  return state().queue.some((pending) => pending.room === undefined);
}

/** Brings up what is asked where the user is now, or takes the pick away. */
export function syncPicks(): void {
  const picks = state();
  const next = current();
  const last = picks.shown;
  picks.shown = undefined;
  if (!next) picks.host?.close();
  else if (picks.host?.open()) {
    picks.shown = next;
    if (next !== last) guardPick();
  }
  picks.host?.requestRender();
}

/** Lends the queue to `host`, opening pick mode in it if picks wait already. */
export function attachPickHost(host: PickHost): void {
  const picks = state();
  picks.host = host;
  picks.shown = undefined;
  if (current()) syncPicks();
}

/**
 * Takes the queue back from `host`. With `decline`, every waiting pick
 * resolves as cancelled: the session that asked is ending.
 */
export function detachPickHost(host: PickHost, decline = false): void {
  const picks = state();
  if (picks.host !== host) return;
  picks.host = undefined;
  if (!decline) return;
  withdrawAll();
}

function withdrawAll(): void {
  for (const pending of [...state().queue])
    pending.settle(undefined, "session-ended");
  for (const withdraw of [...(state().dialogs ?? [])]) withdraw();
}

/**
 * Ends the questions of `ctx`'s session, which is shutting down: those that
 * wait are withdrawn, and what still runs of it can ask no more. Its context
 * works until every extension has shut down, so work that goes on meanwhile
 * would otherwise ask in the session that takes its place.
 */
export function endQuestions(ctx: ExtensionContext): void {
  const picks = state();
  picks.ended ??= new WeakSet();
  if (ctx.hasUI) picks.ended.add(ctx.ui);
  withdrawAll();
}

/** The contexts a question of which was withdrawn. */
const cut = new WeakSet<ExtensionContext>();

/**
 * Whether `ctx`'s session has ended, and with it every question asked in it:
 * for a caller that writes something before it asks.
 */
export function questionsEnded(ctx: ExtensionContext): boolean {
  let ended: boolean;
  try {
    ended = state().ended?.has(ctx.ui) ?? false;
  } catch {
    // Pi refuses the context of a session that was replaced.
    ended = true;
  }
  if (ended) cut.add(ctx);
  return ended;
}

/** Whether Pi refuses `ctx`, whose session was replaced or reloaded. */
function replaced(ctx: ExtensionContext): boolean {
  try {
    return ctx.ui === undefined;
  } catch {
    return true;
  }
}

/**
 * Tells the user in `ctx`, unless its session was replaced: for what nobody
 * waits for, which must not fail because it outlived the session.
 */
export function tell(
  ctx: ExtensionContext,
  text: string,
  level: "info" | "warning" | "error",
): void {
  if (!replaced(ctx)) ctx.ui.notify(text, level);
}

/**
 * Runs `run`, a slash command in `ctx`. One whose question went with its
 * session, or that outlived it, has nothing left to do or to say: it ends,
 * without an error, where it next turns to the UI. Pi itself refuses a context
 * only once every extension has shut down.
 */
export async function runCommand<C extends ExtensionContext>(
  ctx: C,
  run: (ctx: C) => Promise<void>,
): Promise<void> {
  const own: C = Object.create(ctx, {
    ui: {
      get() {
        if (cut.has(own) && state().ended?.has(ctx.ui))
          throw new Error("The session that ran this command has ended");
        return ctx.ui;
      },
    },
  });
  try {
    await run(own);
  } catch (error) {
    if (replaced(ctx) || (cut.has(own) && questionsEnded(ctx))) return;
    throw error;
  }
}

/** Hears once that a question is withdrawn: its signal's abort, or `until`. */
function onWithdrawal(
  { signal, until }: Pick<PickRequest, "signal" | "until">,
  withdraw: (reason: WithdrawalReason) => void,
): () => void {
  const abort = () =>
    withdraw(signal?.reason?.name === "TimeoutError" ? "timeout" : "aborted");
  const over = () => withdraw("aborted");
  signal?.addEventListener("abort", abort, { once: true });
  until?.then(over, over);
  return () => signal?.removeEventListener("abort", abort);
}

/**
 * Asks in the terminal through one of pi's own dialogs, which `ask` opens. Pi
 * takes a dialog down with its session but never settles it, so the end of
 * the session, like every other withdrawal, closes it here.
 */
async function askInDialog<T>(
  ctx: ExtensionContext,
  request: Pick<PickRequest, "signal" | "until" | "onWithdraw">,
  ask: (options: { signal: AbortSignal }) => Promise<T>,
): Promise<T | undefined> {
  if (request.signal?.aborted) return undefined;
  const picks = state();
  picks.dialogs ??= new Set();
  const { dialogs } = picks;
  const closing = new AbortController();
  let withdraw = () => {};
  const withdrawn = new Promise<undefined>((resolve) => {
    withdraw = () => {
      if (!dialogs.delete(withdraw)) return;
      closing.abort();
      cut.add(ctx);
      request.onWithdraw?.();
      resolve(undefined);
    };
  });
  dialogs.add(withdraw);
  const unlisten = onWithdrawal(request, withdraw);
  try {
    return await Promise.race([ask({ signal: closing.signal }), withdrawn]);
  } finally {
    dialogs.delete(withdraw);
    unlisten();
  }
}

/**
 * Asks over RPC: `ask` makes Pi's own request, and what that cannot say goes
 * beside it (`core/questions`). The question waits in the queue as a pick
 * does, which no editor draws in RPC mode. Pi's request is closed before the
 * client hears that the question was withdrawn, so a late answer finds none.
 */
function askOverRpc(
  ctx: ExtensionContext,
  question: Omit<Question, "id">,
  request: Pick<PickRequest, "signal" | "until" | "onWithdraw">,
  ask: (options: { signal: AbortSignal }) => Promise<string | undefined>,
): Promise<string | undefined> {
  const { signal } = request;
  if (signal?.aborted) return Promise.resolve(undefined);
  // Kept: the context is stale by the time a replaced session's work ends.
  const { ui } = ctx;
  const { queue } = state();
  const id = randomUUID();
  const closing = new AbortController();
  const say = (record: QuestionRecord | undefined) =>
    ui.setStatus(QUESTION_STATUS, record && JSON.stringify(record));
  return new Promise((resolve, reject) => {
    const leave = () => {
      const index = queue.indexOf(pending);
      if (index === -1) return false;
      queue.splice(index, 1);
      unlisten();
      return true;
    };
    const pending: Pending = {
      request: { title: question.title, choices: [], signal },
      selected: 0,
      settle(answer, reason) {
        if (!leave()) return;
        if (reason !== undefined) {
          closing.abort();
          say({ v: QUESTION_VERSION, type: "withdrawn", id, reason });
          say(undefined);
          cut.add(ctx);
          request.onWithdraw?.();
        }
        resolve(answer);
      },
    };
    const unlisten = onWithdrawal(request, (reason) =>
      pending.settle(undefined, reason),
    );
    queue.push(pending);
    // These three leave in one go: nothing may come between them.
    say({ v: QUESTION_VERSION, type: "asked", id, ...question });
    const answered = (async () => ask({ signal: closing.signal }))();
    say(undefined);
    answered.then(
      (answer) => pending.settle(answer),
      (error) => {
        if (leave()) reject(error);
      },
    );
  });
}

/**
 * A pick over RPC. A client that reads only Pi's request gets the message or
 * the document under the title, and first the choice the terminal starts on,
 * since that is where selectors start.
 */
async function pickOverRpc(
  ctx: ExtensionContext,
  request: PickRequest,
): Promise<string | undefined> {
  const { kind = "pick", objective, title, message, document } = request;
  const labels = request.choices.map((choice) => choice.label);
  const first = labels[request.initial ?? 0] ?? labels[0];
  const under = document ? `\n\n${document.text}` : message && `\n${message}`;
  const answer = await askOverRpc(
    ctx,
    {
      kind,
      objective,
      title,
      message,
      document,
      choices: request.choices,
      default: first,
    },
    request,
    (options) =>
      ctx.ui.select(
        `${title}${under ?? ""}`,
        [first, ...labels.filter((label) => label !== first)],
        options,
      ),
  );
  return answer !== undefined && labels.includes(answer) ? answer : undefined;
}

/** Whether a modal editor is there to answer a pick in the input. */
export function pickAvailable(): boolean {
  return state().host !== undefined && modeByName(PICK) !== undefined;
}

/**
 * Asks the user to choose one of `choices` in the input itself: the editor
 * switches to pick mode, its box reads PICK, the choices are listed in the
 * input under the question, and the mode it left comes back once the pick resolves. Resolves
 * to the chosen label, or undefined on Esc, on abort, or when the session
 * ends first. Picks asked while one is open wait their turn. Without a modal
 * editor, pi's own selector asks instead. Over RPC the client is asked, and
 * may be asked several at once.
 */
export function pick(
  ctx: ExtensionContext,
  request: PickRequest,
): Promise<string | undefined> {
  if (request.signal?.aborted || request.choices.length === 0)
    return Promise.resolve(undefined);
  if (questionsEnded(ctx)) {
    request.onWithdraw?.();
    return Promise.resolve(undefined);
  }
  const picks = state();
  // A room is drawn by the editor alone: while there is none yet, as in a
  // reload, what it asks waits for it.
  const queued = pickAvailable() || request.room !== undefined;
  if (!queued && ctx.mode === "rpc") return pickOverRpc(ctx, request);
  if (!queued)
    return askInDialog(ctx, request, (options) =>
      ctx.ui.select(
        request.message
          ? `${request.title}\n${request.message}`
          : request.title,
        request.choices.map((choice) => choice.label),
        options,
      ),
    );
  const room = request.room ?? askingRoom()?.id;
  return new Promise((resolve) => {
    const pending: Pending = {
      request,
      room,
      selected: Math.max(
        0,
        Math.min(request.initial ?? 0, request.choices.length - 1),
      ),
      settle(choice, reason) {
        const index = picks.queue.indexOf(pending);
        if (index === -1) return;
        picks.queue.splice(index, 1);
        unlisten();
        syncPicks();
        if (reason !== undefined) {
          cut.add(ctx);
          request.onWithdraw?.();
        }
        resolve(choice);
      },
    };
    const unlisten = onWithdrawal(request, (reason) =>
      pending.settle(undefined, reason),
    );
    picks.queue.push(pending);
    syncPicks();
  });
}

const YES_NO: PickChoice[] = [{ label: "Yes" }, { label: "No" }];

/** A yes-or-no pick; true only for an explicit yes. */
export async function confirm(
  ctx: ExtensionContext,
  title: string,
  message?: string,
  options: { signal?: AbortSignal; objective?: string } = {},
): Promise<boolean> {
  if (questionsEnded(ctx)) return false;
  const available = pickAvailable();
  if (!available && ctx.mode === "rpc")
    return (
      (await askOverRpc(
        ctx,
        {
          kind: "confirm",
          objective: options.objective,
          title,
          message,
          choices: YES_NO,
          default: "Yes",
        },
        options,
        async (o) =>
          (await ctx.ui.confirm(title, message ?? "", o)) === true
            ? "Yes"
            : undefined,
      )) === "Yes"
    );
  if (!available)
    return (
      (await askInDialog(ctx, options, (o) =>
        ctx.ui.confirm(title, message ?? "", o),
      )) === true
    );
  return (
    (await pick(ctx, {
      title,
      message,
      choices: YES_NO,
      signal: options.signal,
    })) === "Yes"
  );
}

/** Asks for a line of text, in pi's own input; undefined when it is dismissed. */
export async function input(
  ctx: ExtensionContext,
  title: string,
  placeholder?: string,
  options: { signal?: AbortSignal; objective?: string } = {},
): Promise<string | undefined> {
  if (questionsEnded(ctx)) return undefined;
  const { objective } = options;
  if (ctx.mode !== "rpc")
    return askInDialog(ctx, options, (o) =>
      ctx.ui.input(title, placeholder, o),
    );
  const answer = await askOverRpc(
    ctx,
    { kind: "input", objective, title, placeholder },
    options,
    (o) => ctx.ui.input(title, placeholder, o),
  );
  return typeof answer === "string" ? answer : undefined;
}

/**
 * Pick mode: no entry key, so only a pick reaches it. The input holds the
 * question, its message, and the choices — inside the input rather than
 * floating over the chat, whose last lines are often what the pick is
 * about. ↑↓, j/k, or Tab move, Enter picks, and Esc or Ctrl+C cancel. Only
 * where a room's conversation asks does Esc go out to the hub instead, and
 * leave the question waiting. Every other key is swallowed, so a waiting draft
 * is kept as it was. The editor gives it no key before `pickTakesKeys`.
 */
export function createPickMode(): ModeDefinition {
  return {
    name: PICK,
    color: { hue: ONE_DARK.yellow, fallback: "warning" },
    onEscape() {
      const pending = current();
      if (pending?.request.room !== undefined) leaveRoom();
      else pending?.settle(undefined);
      return true;
    },
    handleInput(data, mode) {
      const pending = current();
      if (pending === undefined) {
        // Nothing is waiting: an editor left here has nothing to show.
        state().host?.close();
        return;
      }
      const count = pending.request.choices.length;
      if (matchesKey(data, Key.enter)) {
        pending.settle(pending.request.choices[pending.selected]?.label);
        return;
      }
      if (matchesKey(data, Key.ctrl("c"))) {
        pending.settle(undefined);
        return;
      }
      if (
        matchesKey(data, Key.up) ||
        matchesKey(data, "k") ||
        matchesKey(data, Key.shift("tab"))
      )
        pending.selected = (pending.selected + count - 1) % count;
      else if (
        matchesKey(data, Key.down) ||
        matchesKey(data, "j") ||
        matchesKey(data, Key.tab)
      )
        pending.selected = (pending.selected + 1) % count;
      mode.requestRender();
    },
    render(width, theme) {
      const pending = current();
      if (pending === undefined) return [""];
      const waiting = here().length - 1;
      const ofRoom = pending.request.room !== undefined;
      const out = ofRoom ? "esc hub · ctrl+c cancel" : "esc cancel";
      const hint = `↑↓ choose · enter pick · ${out}${waiting > 0 ? ` · ${waiting} more waiting` : ""}`;
      const title = theme.bold(pending.request.title);
      const head = `${title}${theme.fg("dim", `  ${hint}`)}`;
      const message = pending.request.message?.replace(/\n+$/, "");
      const { choices } = pending.request;
      const labelWidth = Math.max(
        ...choices.map((choice) => visibleWidth(choice.label)),
      );
      return [
        // Its end names the one key that cancels a room's question.
        ...(ofRoom && visibleWidth(head) > width
          ? [
              title,
              ...wrapTextWithAnsi(theme.fg("dim", hint), Math.max(1, width)),
            ]
          : [head]),
        ...(message
          ? message
              .split("\n")
              .flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width)))
          : []),
        "",
        ...choices.map((choice, index) => {
          const selected = index === pending.selected;
          const label = `${selected ? "→ " : "  "}${choice.label}`;
          const description =
            choice.description === undefined
              ? ""
              : `${" ".repeat(labelWidth - visibleWidth(choice.label) + 2)}${theme.fg("muted", choice.description)}`;
          return `${selected ? theme.fg("accent", theme.bold(label)) : label}${description}`;
        }),
      ];
    },
  };
}
