import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  Key,
  matchesKey,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { ONE_DARK } from "../theme/api.ts";
import { modeByName } from "./registry.ts";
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
}

/** A pick waiting in the queue, and the way to resolve it. */
interface Pending {
  request: PickRequest;
  selected: number;
  guardUntil?: number;
  settle(choice: string | undefined): void;
}

/**
 * What the editor lends the queue: the way into pick mode and back out.
 * `open` remembers the mode it leaves; `close` returns to it.
 */
export interface PickHost {
  open(): void;
  hasFocus?(): boolean;
  close(): void;
  requestRender(): void;
}

interface PickState {
  queue: Pending[];
  host: PickHost | undefined;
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

/** The pick the input shows: the oldest still waiting. */
function current(): Pending | undefined {
  return state().queue[0];
}

export function pickPending(): boolean {
  return current() !== undefined;
}

/** Lends the queue to `host`, opening pick mode in it if picks wait already. */
export function attachPickHost(host: PickHost): void {
  const picks = state();
  picks.host = host;
  if (picks.queue.length > 0) host.open();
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
  for (const pending of [...picks.queue]) pending.settle(undefined);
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
 * editor, pi's own selector asks instead.
 */
export function pick(
  ctx: ExtensionContext,
  request: PickRequest,
): Promise<string | undefined> {
  if (request.signal?.aborted || request.choices.length === 0)
    return Promise.resolve(undefined);
  const picks = state();
  const host = pickAvailable() ? picks.host : undefined;
  if (host === undefined)
    return ctx.ui.select(
      request.message ? `${request.title}\n${request.message}` : request.title,
      request.choices.map((choice) => choice.label),
      request.signal ? { signal: request.signal } : undefined,
    );
  return new Promise((resolve) => {
    const abort = () => pending.settle(undefined);
    const pending: Pending = {
      request,
      guardUntil: host.hasFocus?.() ? Date.now() + 350 : 0,
      selected: Math.max(
        0,
        Math.min(request.initial ?? 0, request.choices.length - 1),
      ),
      settle(choice) {
        const index = picks.queue.indexOf(pending);
        if (index === -1) return;
        picks.queue.splice(index, 1);
        request.signal?.removeEventListener("abort", abort);
        if (picks.queue.length === 0) picks.host?.close();
        else {
          if (index === 0 && picks.host?.hasFocus?.())
            picks.queue[0].guardUntil = Date.now() + 350;
          picks.host?.requestRender();
        }
        resolve(choice);
      },
    };
    request.signal?.addEventListener("abort", abort, { once: true });
    picks.queue.push(pending);
    if (picks.queue.length === 1) host.open();
    else host.requestRender();
  });
}

/** A yes-or-no pick; true only for an explicit yes. */
export async function confirm(
  ctx: ExtensionContext,
  title: string,
  message?: string,
  options: { signal?: AbortSignal } = {},
): Promise<boolean> {
  if (!pickAvailable())
    return options.signal
      ? ctx.ui.confirm(title, message ?? "", { signal: options.signal })
      : ctx.ui.confirm(title, message ?? "");
  return (
    (await pick(ctx, {
      title,
      message,
      choices: [{ label: "Yes" }, { label: "No" }],
      signal: options.signal,
    })) === "Yes"
  );
}

/**
 * Pick mode: no entry key, so only a pick reaches it. The input holds the
 * question, its message, and the choices — inside the input rather than
 * floating over the chat, whose last lines are often what the pick is
 * about. ↑↓, j/k, or Tab move,
 * Enter picks, and Esc or Ctrl+C cancel. Every other key is swallowed, so a
 * waiting draft is kept as it was.
 */
export function createPickMode(): ModeDefinition {
  return {
    name: PICK,
    color: { hue: ONE_DARK.yellow, fallback: "warning" },
    onEscape() {
      current()?.settle(undefined);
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
        if (Date.now() < (pending.guardUntil ?? 0)) return;
        pending.settle(pending.request.choices[pending.selected]?.label);
        return;
      }
      pending.guardUntil = 0;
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
      const waiting = state().queue.length - 1;
      const hint = theme.fg(
        "dim",
        `  ↑↓ choose · enter pick · esc cancel${waiting > 0 ? ` · ${waiting} more waiting` : ""}`,
      );
      const message = pending.request.message?.replace(/\n+$/, "");
      const { choices } = pending.request;
      const labelWidth = Math.max(
        ...choices.map((choice) => visibleWidth(choice.label)),
      );
      return [
        `${theme.bold(pending.request.title)}${hint}`,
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
