import {
  createScreenMode,
  type ModeContext,
  type ModeDefinition,
  moveCursor,
  runKey,
  type Screen,
  type ScreenStack,
  type Scroll,
  scrollKey,
} from "../../core/modal/api.ts";
import {
  followNotifications,
  type Listed,
  notifications,
  refreshNotifications,
} from "../../core/notifications/api.ts";
import { loadedVersion, versionLine } from "../../session/version/api.ts";
import { ACCENT, listKeys, renderList } from "./panel.ts";

export { listKeys, renderList } from "./panel.ts";

/** How often the ages are drawn again while nothing else changes. */
export const AGE_MS = 30_000;

/** What the mode reads: the list, and a way to hear that it may be another. */
export interface NotificationsSource {
  list(): readonly Listed[];
  follow(listener: () => void): () => void;
  /** Has the list asked anew of whoever it comes from, as the mode is entered. */
  refresh?(): void;
  now?(): number;
}

const session: NotificationsSource = {
  list: notifications,
  follow: followNotifications,
  refresh: refreshNotifications,
};

/**
 * The `notifications` mode: entered with `n` from normal mode or another view, it fills the
 * screen with what waits for the user, what they have not seen first. It decides
 * nothing and knows no source: `enter` opens the selected one as its
 * source opens it, `x` dismisses it through what its source has for that,
 * and of one that cannot be it says why. A key acts only on the one that
 * is selected on screen. The list is the sources' and is asked of them on
 * each frame; the mode polls nothing and draws again when one of them says
 * that it changed.
 */
export function createNotificationsMode(
  source: NotificationsSource = session,
): ModeDefinition & { screens: ScreenStack; reset(): void } {
  /** The key under the cursor, from the first frame on: that frame puts it on the first row. */
  let selected: string | undefined;
  /**
   * The key the last frame showed under the cursor. A key acts on that and
   * on nothing else: not on a row the cursor moved to since, which may be
   * one that a change put there and no frame has shown.
   */
  let drawn: string | undefined;
  /** What that row said, by identity (`Notification.revision`). */
  let revision: string | undefined;
  /** What the last key came to, when that is worth a line. */
  let note: string | undefined;
  let unfollow: (() => void) | undefined;
  let clock: ReturnType<typeof setInterval> | undefined;

  const reset = (): void => {
    unfollow?.();
    unfollow = undefined;
    if (clock !== undefined) clearInterval(clock);
    clock = undefined;
    selected = undefined;
    drawn = undefined;
    revision = undefined;
    note = undefined;
  };

  /** The one a key acts on: what the last frame showed selected, if the cursor is still on it and it is still there. */
  const subject = (): Listed | undefined =>
    drawn !== undefined && drawn === selected
      ? source.list().find((item) => item.key === selected)
      : undefined;

  /** The items a page of the last frame had. */
  let room = 0;
  /** Moves the cursor as a scroll says: the list is its window, so that is how it scrolls. */
  const move = (by: Scroll): void => {
    // Before a frame there is no cursor to move.
    if (selected === undefined) return;
    const before = selected;
    selected = moveCursor(
      source.list().map((item) => item.key),
      selected,
      by,
      room,
    );
    // What was said of a row is not said of the next one, by the wheel either.
    if (selected !== before) note = undefined;
  };
  /** The list's keys, each doing what it says for the one a frame drew selected. */
  const keys = () =>
    listKeys(subject(), {
      open: (mode) => {
        note = subject()?.open(mode);
      },
      hide: (mode: ModeContext) => {
        const item = subject();
        // Opening shows all there is of it; a dismissal is for what was read.
        if (item && item.revision !== revision)
          note = "It says something else by now: x hides what you see";
        else if (item?.dismiss) item.dismiss(mode);
        else if (item) note = item.stays ?? "It cannot be hidden";
      },
    });

  const list = (): Screen => ({
    scroll: move,
    keys,
    onCover() {
      drawn = undefined;
    },
    handleInput(data, mode) {
      note = undefined;
      const by = scrollKey(data);
      if (by) move(by);
      // What changed without a word, as records another Pi wrote.
      else if (data === "r") source.refresh?.();
      else runKey(keys(), data, mode, definition.screens.offered);
      mode.requestRender();
    },
    render(width, height, theme) {
      const items = source.list();
      // The cursor starts on the row this frame shows first, and stays with it.
      selected ??= items[0]?.key;
      const frame = renderList(
        {
          items,
          selected,
          now: (source.now ?? Date.now)(),
          ...(note === undefined ? {} : { note }),
        },
        width,
        height,
        theme,
      );
      room = frame.room;
      drawn = frame.shown;
      revision = items.find((item) => item.key === drawn)?.revision;
      return frame.lines;
    },
  });

  const definition = createScreenMode({
    name: "notifications",
    entryKey: "n",
    inRoom: true,
    color: ACCENT,
    title: "Notifications",
    about: () => {
      const version = loadedVersion();
      return version && versionLine(version);
    },
    root: list,
    onEnter: (mode) => {
      reset();
      source.refresh?.();
      unfollow = source.follow(() => mode.requestRender());
      // The ages go on while it is open; nothing is read for that.
      clock = setInterval(() => mode.requestRender(), AGE_MS);
      clock.unref?.();
    },
    onExit: reset,
  });
  // The whole name does not fit the mode's box.
  return Object.assign(definition, { label: "notif", reset });
}
