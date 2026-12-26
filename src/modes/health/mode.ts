import { matchesKey } from "@earendil-works/pi-tui";
import {
  createScreenMode,
  dispatch,
  type ModeContext,
  type ModeDefinition,
  type Screen,
  type ScreenStack,
  type Scroll,
  scrollKey,
  scrollRows,
} from "../../core/modal/api.ts";
import { takeSelection } from "../../core/notifications/api.ts";
import {
  type Board,
  followHealth,
  type HealthItem,
  healthBoard,
  healthVersion,
  refreshHealth,
} from "../../workflows/orca/api.ts";
import { ACCENT, renderDetails, renderList } from "./panel.ts";

export { actHint, renderDetails, renderList } from "./panel.ts";

/**
 * What the mode reads: the list the session keeps, which Orca runs, a way
 * to hear that the list was read again, and one to have it read right now.
 */
export interface HealthSource {
  board(): Board | undefined;
  version(): string | undefined;
  follow(listener: () => void): () => void;
  refresh(): Promise<void>;
  /** Gives a `/orca` line to the conversation the key was pressed in. */
  act(line: string, mode: ModeContext): void;
}

const session: HealthSource = {
  board: healthBoard,
  version: healthVersion,
  follow: followHealth,
  refresh: refreshHealth,
  act: (line, mode) => dispatch("health", line, mode.target),
};

/**
 * The `health` mode: entered with `h` from normal mode, it fills the screen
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
    drawn !== undefined && drawn === selected ? current() : undefined;

  /** The keys that act, on the list and in an item's details alike. */
  const acts = (data: string, mode: ModeContext): boolean => {
    if (data === "s") {
      // The setup and the checks anew, whatever is listed and selected.
      source.act("/health setup", mode);
      mode.switchTo("normal");
      return true;
    }
    const verb =
      data === "f"
        ? "fix "
        : data === "d"
          ? "done "
          : data === "x"
            ? "dismiss "
            : data === "u"
              ? "reopen "
              : undefined;
    if (verb === undefined) return false;
    const item = subject();
    // A signal has nothing to fix or to mark, and the verb would only say so.
    if (item === undefined || item.kind === "signal") return true;
    source.act(`/health ${verb}${item.id}`, mode);
    // A fix talks in the chat, and may ask there: the screen makes way.
    if (verb === "fix ") mode.switchTo("normal");
    return true;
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
    return {
      handleInput(data, mode) {
        const by = scrollKey(data);
        if (by) scroll(by);
        else acts(data, mode);
        mode.requestRender();
      },
      scroll,
      render(width, height, theme) {
        const item = current();
        const frame = renderDetails(item, offset, width, height, theme);
        room = frame.room;
        offset = frame.offset;
        // Its first row names it, where there is one.
        drawn = height > 0 && width > 0 ? item?.id : undefined;
        return frame.lines;
      },
    };
  };

  /** The rows the last frame gave the items. */
  let room = 0;
  /** Moves the cursor as a scroll says: the list is its window, so that is how it scrolls. */
  const move = (by: Scroll): void => {
    const rows = items();
    // Before a frame there is no cursor to move.
    if (selected === undefined || !rows.length) return;
    const step = scrollRows(by, room);
    const cursor = rows.findIndex((item) => item.id === selected);
    const next =
      step === "start"
        ? 0
        : step === "end"
          ? rows.length - 1
          : cursor < 0
            ? // The row it was on is gone: it comes back at the nearer end.
              step > 0
              ? 0
              : rows.length - 1
            : Math.min(rows.length - 1, Math.max(0, cursor + step));
    selected = rows[next]?.id;
  };

  const list = (): Screen => ({
    scroll: move,
    handleInput(data, mode) {
      const by = scrollKey(data);
      if (by) {
        move(by);
        mode.requestRender();
        return;
      }
      if (matchesKey(data, "enter")) {
        const item = subject();
        if (item === undefined) return;
        // What is shown whole stays the one that was chosen.
        selected = item.id;
        definition.screens.push(details(), mode);
        return;
      }
      if (data === "r") {
        void source.refresh().catch(() => {
          // What does not read now is as it was; the next look tries again.
        });
        return;
      }
      acts(data, mode);
    },
    render(width, height, theme) {
      // The cursor starts on the row this frame shows first, and stays with it.
      selected ??= items()[0]?.id;
      const frame = renderList(
        { board: source.board(), version: source.version(), selected },
        width,
        height,
        theme,
      );
      room = frame.room;
      drawn = frame.shown;
      return frame.lines;
    },
  });

  const definition = createScreenMode({
    name: "health",
    entryKey: "h",
    inRoom: true,
    color: ACCENT,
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
