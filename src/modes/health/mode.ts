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
import {
  type Board,
  followHealth,
  type HealthItem,
  healthBoard,
  healthVersion,
  refreshHealth,
} from "../../workflows/orca/api.ts";
import { ACCENT, renderDetails, renderList } from "./panel.ts";

export { renderDetails, renderList } from "./panel.ts";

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
  act: (line, mode) => dispatch("orca", line, mode.target),
};

/**
 * The `health` mode: entered with `h` from normal mode, it fills the screen
 * with what is wrong, the worst first, and `enter` shows one item whole. It
 * decides nothing: a key that acts gives a `/orca doctor` line with the
 * item's id to the conversation, and the verb refuses what may not be. A
 * key acts only on the item that is selected on screen. The list is the
 * session's and is read there; the mode reads nothing and polls nothing,
 * and draws again when the session says it read.
 */
export function createHealthMode(
  source: HealthSource = session,
): ModeDefinition & { screens: ScreenStack; reset(): void } {
  /** The id under the cursor; undefined is the first row. */
  let selected: string | undefined;
  let unfollow: (() => void) | undefined;

  const reset = (): void => {
    unfollow?.();
    unfollow = undefined;
    selected = undefined;
  };

  const items = (): readonly HealthItem[] =>
    source.board()?.listing.items ?? [];
  /** The item the cursor is on: the first while none was chosen, none once the chosen one is gone. */
  const current = (): HealthItem | undefined =>
    selected === undefined
      ? items()[0]
      : items().find((item) => item.id === selected);

  /** The keys that act, on the list and in an item's details alike. */
  const acts = (data: string, mode: ModeContext): boolean => {
    const verb =
      data === "f"
        ? ""
        : data === "d"
          ? "done "
          : data === "x"
            ? "dismiss "
            : data === "u"
              ? "reopen "
              : undefined;
    if (verb === undefined) return false;
    const item = current();
    // A signal has nothing to fix or to mark, and the verb would only say so.
    if (item === undefined || item.kind === "signal") return true;
    source.act(`/orca doctor ${verb}${item.id}`, mode);
    // A fix talks in the chat, and may ask there: the screen makes way.
    if (verb === "") mode.switchTo("normal");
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
        const drawn = renderDetails(current(), offset, width, height, theme);
        room = drawn.room;
        offset = drawn.offset;
        return drawn.lines;
      },
    };
  };

  const list = (): Screen => ({
    handleInput(data, mode) {
      const rows = items();
      const down = data === "j" || matchesKey(data, "down");
      const up = data === "k" || matchesKey(data, "up");
      if (down || up) {
        if (!rows.length) return;
        const cursor = rows.findIndex((item) => item.id === current()?.id);
        const next =
          cursor < 0
            ? down
              ? 0
              : rows.length - 1
            : Math.min(rows.length - 1, Math.max(0, cursor + (down ? 1 : -1)));
        selected = rows[next]?.id;
        mode.requestRender();
        return;
      }
      if (data === "g" || data === "G") {
        selected = rows.at(data === "g" ? 0 : -1)?.id;
        mode.requestRender();
        return;
      }
      if (matchesKey(data, "enter")) {
        const item = current();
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
      return renderList(
        { board: source.board(), version: source.version(), selected },
        width,
        height,
        theme,
      );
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
      unfollow = source.follow(() => mode.requestRender());
      // The one time the mode has the list read: as it opens, git included.
      void source.refresh().catch(() => {});
    },
    onExit: reset,
  });
  return Object.assign(definition, { reset });
}
