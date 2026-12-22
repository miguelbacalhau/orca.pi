import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onNotice } from "../notice/api.ts";
import { hubPickWaits } from "./pick.ts";
import { askingRoom, currentRoom, onRoomChange, renderRoom } from "./room.ts";

/**
 * What the hub asks and says while the user is in a room, whose view covers
 * Pi's chat. A dialog waits until the user is out: it would take the keys meant
 * for the room, and be answered without being read. One the user opened from
 * the room is shown at once. A notice is shown in both.
 */

type UI = ExtensionContext["ui"];
interface DialogOptions {
  signal?: AbortSignal;
  timeout?: number;
}

/** How to give up each dialog that waits, for the end of the session. */
const waiting = new Set<() => void>();

/** Whether the hub asks something the user, in a room, cannot see. */
export function hubWaits(): boolean {
  return currentRoom() !== undefined && (waiting.size > 0 || hubPickWaits());
}

/** Resolves once the user is out: true to go on, false when it was given up. */
function out({ signal, timeout }: DialogOptions): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = (go: boolean) => {
      clearTimeout(timer);
      unlisten();
      waiting.delete(giveUp);
      signal?.removeEventListener("abort", giveUp);
      renderRoom();
      resolve(go);
    };
    const giveUp = () => end(false);
    const unlisten = onRoomChange(() => {
      if (!currentRoom()) end(true);
    });
    // As Pi counts it down when it is on screen.
    if (timeout !== undefined) timer = setTimeout(giveUp, timeout);
    signal?.addEventListener("abort", giveUp, { once: true });
    waiting.add(giveUp);
    // The room says that the hub waits.
    renderRoom();
  });
}

/** Gives up the dialogs that wait: their session ends. */
export function dropHeld(): void {
  for (const giveUp of [...waiting]) giveUp();
}

const held = Symbol.for("orca.pi/held-ui");

/**
 * Makes `ui`, the one object every extension of the session is handed, heed
 * the room. Anything asked through it, by us or by another extension, passes.
 */
export function holdHubUI(ui: UI): void {
  const marked = ui as UI & { [held]?: true };
  if (marked[held]) return;
  marked[held] = true;
  const away = () => currentRoom() !== undefined && !askingRoom();
  const hold = <A extends unknown[], T>(
    ask: ((...args: A) => Promise<T>) | undefined,
    none: T,
    options: (args: A) => DialogOptions | undefined,
  ) =>
    ask &&
    (async (...args: A): Promise<T> => {
      if (away() && !(await out(options(args) ?? {}))) return none;
      return ask(...args);
    });
  const own = <K extends keyof UI>(name: K): UI[K] | undefined =>
    typeof ui[name] === "function" ? ui[name] : undefined;
  Object.assign(
    ui,
    Object.fromEntries(
      Object.entries({
        select: hold(own("select"), undefined, (args) => args[2]),
        confirm: hold(own("confirm"), false, (args) => args[2]),
        input: hold(own("input"), undefined, (args) => args[2]),
        editor: hold(own("editor"), undefined, () => undefined),
        custom: hold(
          own("custom") as
            | ((...args: unknown[]) => Promise<unknown>)
            | undefined,
          undefined,
          () => undefined,
        ),
      }).filter(([, method]) => method !== undefined),
    ),
  );
  const notify = own("notify");
  if (notify)
    ui.notify = (message, type) => {
      if (!askingRoom()) notify(message, type);
      currentRoom()?.say(type ?? "info", message, !askingRoom());
    };
}

/** Shows the hub's lasting notices in the room too. */
export function hearNotices(): void {
  onNotice((text, level) =>
    currentRoom()?.say(
      level === "error" || level === "warning" ? level : "info",
      text,
      true,
    ),
  );
}
