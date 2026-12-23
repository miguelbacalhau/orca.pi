import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { pick, pickShown } from "./pick.ts";
import { onRoomChange } from "./room.ts";

/** What quitting would stop: each thing as itself, and all in words. */
interface Stops {
  what: unknown[];
  message: string;
}
/** Says what quitting now would stop; undefined when nothing. */
let stops: (() => Stops | undefined) | undefined;
/** What withdraws the question whether to quit, while it is asked. */
let asking: AbortController | undefined;

/** Has the user asked before Pi quits, while `why` names something. */
export function guardQuit(why: typeof stops): void {
  stops = why;
}

/** Whether that question is on screen, not one it waits behind. */
export const askingToQuit = (): boolean =>
  asking !== undefined && pickShown(asking.signal);

const QUIT = "Quit";

/**
 * Quits through `leave`, after one question when that would stop something.
 * Every way to quit from the input comes here. Pi lets no extension hold back
 * the others: a signal, or another extension's `ctx.shutdown()`.
 */
export function quit(ctx: ExtensionContext, leave: () => void): void {
  if (asking) return;
  const now = stopped();
  if (now === undefined) {
    leave();
    return;
  }
  ask(ctx, leave, now);
}

function stopped(): Stops | undefined {
  try {
    return stops?.();
  } catch {
    // What cannot be told must not keep the user from quitting.
    return undefined;
  }
}

/** Asks about `named`, and again when by the answer something else would stop. */
function ask(ctx: ExtensionContext, leave: () => void, named: Stops): void {
  // It was asked where the user was: elsewhere it would wait unseen.
  const moved = new AbortController();
  asking = moved;
  const unlisten = onRoomChange(() => moved.abort());
  pick(ctx, {
    title: "Quit Pi?",
    message: named.message,
    choices: [{ label: "Stay" }, { label: QUIT }],
    signal: moved.signal,
  })
    .finally(() => {
      asking = undefined;
      unlisten();
    })
    .then((choice) => {
      if (choice !== QUIT) return;
      const now = stopped();
      if (now?.what.some((one) => !named.what.includes(one)))
        ask(ctx, leave, now);
      else leave();
    });
}
