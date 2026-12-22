import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { pick } from "./pick.ts";
import { onRoomChange } from "./room.ts";

/** Says what quitting now would stop; undefined when nothing. */
let stops: (() => string | undefined) | undefined;
let asking = false;

/** Has the user asked before Pi quits, while `why` names something. */
export function guardQuit(why: typeof stops): void {
  stops = why;
}

/** Whether the user is being asked, or will be once that question's turn comes. */
export const askingToQuit = (): boolean => asking;

const QUIT = "Quit";

/**
 * Quits through `leave`, after one question when that would stop something.
 * Every way to quit from the input comes here. Pi lets no extension hold back
 * the others: a signal, or another extension's `ctx.shutdown()`.
 */
export function quit(ctx: ExtensionContext, leave: () => void): void {
  let message: string | undefined;
  try {
    message = stops?.();
  } catch {
    // What cannot be told must not keep the user from quitting.
  }
  if (message === undefined) {
    leave();
    return;
  }
  if (asking) return;
  asking = true;
  // It was asked where the user was: elsewhere it would wait unseen.
  const moved = new AbortController();
  const unlisten = onRoomChange(() => moved.abort());
  pick(ctx, {
    title: "Quit Pi?",
    message,
    choices: [{ label: "Stay" }, { label: QUIT }],
    signal: moved.signal,
  })
    .then((choice) => {
      if (choice === QUIT) leave();
    })
    .finally(() => {
      asking = false;
      unlisten();
    });
}
