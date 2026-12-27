import {
  type Cell,
  createScreenMode,
  currentRoom,
  dispatch,
  type ModeContext,
  type ModeDefinition,
  moveCursor,
  runKey,
  type Screen,
  type ScreenStack,
  type Scroll,
  scrollKey,
  scrollRows,
} from "../../core/modal/api.ts";
import { takeSelection } from "../../core/notifications/api.ts";
import { loadedVersion, versionLine } from "../../session/version/api.ts";
import {
  type Board,
  followHealth,
  type HealthItem,
  healthBoard,
  refreshHealth,
} from "../../workflows/orca/api.ts";
import {
  ACCENT,
  type HealthActs,
  itemKeys,
  renderDetails,
  renderList,
} from "./panel.ts";

export {
  detailText,
  hiddenBlocker,
  itemKeys,
  renderDetails,
  renderList,
} from "./panel.ts";

/**
 * What the mode reads: the list the session keeps, a way to hear that the
 * list was read again, and one to have it read right now.
 */
export interface HealthSource {
  board(): Board | undefined;
  follow(listener: () => void): () => void;
  refresh(): Promise<void>;
  /** Gives a `/orca` line to the conversation the key was pressed in. */
  act(line: string, mode: ModeContext): void;
}

const session: HealthSource = {
  board: healthBoard,
  follow: followHealth,
  refresh: refreshHealth,
  act: (line, mode) => dispatch("health", line, mode.target),
};

/**
 * The `health` mode: entered with `h` from normal mode or another view, it fills the screen
 * with what is wrong, the worst first, and `enter` shows one item whole. It
 * decides nothing: a key that acts gives a `/health` line with the
 * item's id to the conversation, and the verb refuses what may not be. A
 * key acts only on the item that is selected on screen. The list is the
 * session's and is read there; the mode reads nothing and polls nothing,
 * and draws again when the session says it read.
 */
export function createHealthMode(
  source: HealthSource = session,
): ModeDefinition & { screens: ScreenStack; reset(): void } {
  /** The id under the cursor, from the first frame on: that frame puts it on the first row. */
  let selected: string | undefined;
  /**
   * The id the last frame showed under the cursor, or whole. A key acts on
   * that and on nothing else: not on a row the cursor moved to since, which
   * may be one that a read put there and no frame has shown.
   */
  let drawn: string | undefined;
  /**
   * What a live issue was when that frame drew it: one keeps its id while it
   * becomes another finding, which no key acts on before a frame has shown it.
   */
  let drawnAs: string | undefined;
  let unfollow: (() => void) | undefined;

  const reset = (): void => {
    unfollow?.();
    unfollow = undefined;
    selected = undefined;
    drawn = undefined;
  };

  const items = (): readonly HealthItem[] =>
    source.board()?.listing.items ?? [];
  /** The item the cursor is on, none once it is gone from the list. */
  const current = (): HealthItem | undefined =>
    selected === undefined
      ? undefined
      : items().find((item) => item.id === selected);
  /** The item a key acts on: the one the last frame showed selected, if the cursor is still on it. */
  const subject = (): HealthItem | undefined =>
    drawn !== undefined &&
    drawn === selected &&
    current()?.live?.state === drawnAs
      ? current()
      : undefined;

  /** Gives the `/health` line for the item a frame drew selected. */
  const health =
    (verb: string) =>
    (mode: ModeContext): void => {
      const item = subject();
      // A signal has nothing to fix or to mark, and the verb would only say so.
      if (item === undefined || item.kind === "signal") return;
      source.act(`/health ${verb}${item.id}`, mode);
      // A fix talks in the chat, and may ask there: the screen makes way.
      if (verb === "fix ") mode.switchTo("normal");
    };
  /** The keys that act, on the list and in an item's details alike. */
  const acts: HealthActs = {
    fix: health("fix "),
    done: health("done "),
    hide: health("dismiss "),
    reopen: health("reopen "),
    // The setup and the checks anew, whatever is listed and selected.
    setup: (mode) => {
      source.act("/health setup", mode);
      mode.switchTo("normal");
    },
  };
  /** Has the list read again, git included. */
  const read = (): void => {
    void source.refresh().catch(() => {
      // What does not read now is as it was; the next look tries again.
    });
  };

  const details = (): Screen => {
    let offset = 0;
    /** The rows the last frame gave the text. */
    let room = 0;
    const scroll = (by: Scroll): void => {
      const rows = scrollRows(by, room - 2);
      if (rows === "start") offset = 0;
      else if (rows === "end") offset = Number.MAX_SAFE_INTEGER;
      else offset = Math.max(0, offset + rows);
    };
    const keys = () =>
      itemKeys(subject(), acts, false, currentRoom() !== undefined);
    return {
      keys,
      onCover() {
        drawn = undefined;
      },
      handleInput(data, mode) {
        const by = scrollKey(data);
        if (by) scroll(by);
        else if (data === "r") read();
        else runKey(keys(), data, mode, definition.screens.offered);
        mode.requestRender();
      },
      scroll,
      render(width, height, theme) {
        const item = current();
        const frame = renderDetails(
          item,
          offset,
          width,
          height,
          theme,
          currentRoom() !== undefined,
        );
        room = frame.room;
        offset = frame.offset;
        drawn = frame.shown ? item?.id : undefined;
        drawnAs = item?.live?.state;
        return frame.lines;
      },
    };
  };

  /** The items a page of the last frame had. */
  let room = 0;
  /** Moves the cursor as a scroll says: the list is its window, so that is how it scrolls. */
  const move = (by: Scroll): void => {
    // Before a frame there is no cursor to move.
    if (selected === undefined) return;
    selected = moveCursor(
      items().map((item) => item.id),
      selected,
      by,
      room,
    );
  };
  const listKeys = () =>
    itemKeys(
      subject(),
      {
        ...acts,
        open: (mode) => {
          const item = subject();
          if (item === undefined) return;
          // What is shown whole stays the one that was chosen.
          selected = item.id;
          definition.screens.push(details(), mode);
        },
      },
      true,
      currentRoom() !== undefined,
    );
  /** Where the last frame drew the list: the wheel moves it only from there. */
  let box: { width: number; height: number } | undefined;

  const list = (): Screen => ({
    scroll(by: Scroll, at?: Cell) {
      // The preview is no list and scrolls nowhere: the wheel over it moves nothing.
      if (at && box && (at.x >= box.width || at.y >= box.height)) return;
      move(by);
    },
    keys: listKeys,
    onCover() {
      drawn = undefined;
    },
    handleInput(data, mode) {
      const by = scrollKey(data);
      if (by) move(by);
      else if (data === "r") read();
      else runKey(listKeys(), data, mode, definition.screens.offered);
      mode.requestRender();
    },
    render(width, height, theme) {
      // The cursor starts on the row this frame shows first, and stays with it.
      selected ??= items()[0]?.id;
      const frame = renderList(
        {
          board: source.board(),
          selected,
          inRoom: currentRoom() !== undefined,
        },
        width,
        height,
        theme,
      );
      room = frame.room;
      box = frame.list;
      drawn = frame.shown;
      drawnAs = current()?.live?.state;
      return frame.lines;
    },
  });

  const definition = createScreenMode({
    name: "health",
    entryKey: "h",
    inRoom: true,
    color: ACCENT,
    title: "Health",
    about: () => {
      const version = loadedVersion();
      return version && versionLine(version);
    },
    root: list,
    onEnter: (mode) => {
      reset();
      // A notification that was opened here is what the cursor starts on.
      selected = takeSelection("health");
      unfollow = source.follow(() => mode.requestRender());
      // The one time the mode has the list read: as it opens, git included.
      void source.refresh().catch(() => {});
    },
    onExit: reset,
  });
  return Object.assign(definition, { reset });
}
