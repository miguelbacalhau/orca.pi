import type { Theme } from "@earendil-works/pi-coding-agent";
import { type KeyId, matchesKey } from "@earendil-works/pi-tui";
import { grid, hintRow, screenOf, shape, textBox } from "../layout/api.ts";
import { type ModeColor, paint, themeColor } from "../theme/api.ts";
import { type Scroll, scrollKey, scrollRows } from "./scroll.ts";
import type { ModeContext, ModeDefinition, Offered, Screen } from "./types.ts";

/**
 * One key of a screen, declared once: the `?` screen lists it, the hint row
 * offers it while it does something, and `runKey` calls it. So no hint can
 * promise what the key does not do.
 */
export interface Key {
  /**
   * What is pressed: a character as typed (`x`, `X`), or a name as pi-tui
   * knows it (`enter`, `tab`, `shift+tab`, `space`, `ctrl+o`). More than
   * one do the same.
   */
  keys: readonly string[];
  /** What it does, for the `?` screen. */
  does: string;
  /** What the hint row calls it, after the first of `keys`; without one it is on the `?` screen only. */
  hint?: string;
  /**
   * Whether it does something for what is selected now. Default: it does.
   * Only then is it hinted, and only then does pressing it do anything.
   */
  on?: boolean;
  /**
   * One of the keys every screen has (`tab`, say), which the `?` screen
   * lists once for all: declared for what it is called and does here, and
   * not listed again.
   */
  everywhere?: boolean;
  /** Does it. A key without one is said only: another handler has it. */
  run?(mode: ModeContext): void;
}

/** The keys of one thing on a screen: a row, a box, the mode. */
export interface KeyGroup {
  /** What they act on, as the `?` screen heads them: `A worktree`. */
  title: string;
  keys: readonly Key[];
}

/** Whether `data` is the key `id` of a `Key`. */
export function pressed(data: string, id: string): boolean {
  if (id === "space") return data === " ";
  return id.length === 1 ? data === id : matchesKey(data, id as KeyId);
}

/** What a key is said to do: on the last row, or else on the `?` screen. */
const saidOf = (key: Key): string => key.hint ?? key.does;

/** What `groups` offer now: see `Offered`. */
export function offeredBy(groups: readonly KeyGroup[]): Offered {
  const offered = new Map<string, string>();
  for (const { keys } of groups)
    for (const key of keys)
      if (key.on !== false)
        for (const id of key.keys)
          if (!offered.has(id)) offered.set(id, saidOf(key));
  return offered;
}

/**
 * Runs the first key of `groups` that `data` is and that does something
 * now: one that is not offered (`on`) is not run either, so the last row
 * says all that a key will do. With `shown`, what the frame on screen
 * offered, it runs only when that frame offered the key for the same
 * thing: what became possible, or another thing, since the frame was drawn
 * waits for the next one. False when it ran none.
 */
export function runKey(
  groups: readonly KeyGroup[],
  data: string,
  mode: ModeContext,
  shown?: Offered,
): boolean {
  for (const { keys } of groups)
    for (const key of keys) {
      if (!key.run || key.on === false) continue;
      const id = key.keys.find((id) => pressed(data, id));
      if (id === undefined) continue;
      if (shown !== undefined && shown.get(id) !== saidOf(key)) return false;
      key.run(mode);
      return true;
    }
  return false;
}

/** What the hint row offers of `groups`, in their order: the keys that act now. */
export function keyHints(groups: readonly KeyGroup[]): string[] {
  return groups.flatMap(({ keys }) =>
    keys.flatMap((key) =>
      key.hint === undefined || key.on === false
        ? []
        : [`${key.keys[0] ?? ""} ${key.hint}`],
    ),
  );
}

/** Where `esc` goes from a screen: out of the mode, or one screen back. */
export type WayOut = "close" | "back";

/**
 * A screen's last row: the keys of `groups` that act now, and at the right
 * end, where it never goes, the `?` screen and what `esc` does.
 */
export function screenHints(
  groups: readonly KeyGroup[],
  out: WayOut,
  width: number,
  theme: Theme,
): string {
  return hintRow(keyHints(groups), ["? keys", `esc ${out}`], width, theme);
}

/** The keys every screen of every mode has. */
const EVERYWHERE: readonly (readonly [string, string])[] = [
  [
    "j/k  ↓/↑",
    "move the cursor of a list, or scroll a text; a list stops at its ends",
  ],
  ["ctrl+u/d  pgup/pgdn", "half a page, a whole page"],
  ["home/end  G", "the first and the last row, the top and the end"],
  ["tab  shift+tab", "the next and the previous box"],
  ["enter", "open the selected row"],
  ["r", "read again"],
  [
    "esc",
    "one step back; from the first screen, close: never back to another view",
  ],
];

/** The row of the keys that open the `views`, from any of them. */
const switching = (
  views: readonly ModeDefinition[],
): (readonly [string, string])[] =>
  views.length < 2
    ? []
    : [
        [
          views.map((view) => view.entryKey).join("  "),
          `go straight to that view: ${views.map((view) => view.name).join(", ")}`,
        ],
      ];

/**
 * The rows of the `?` screen: the keys of every mode, with those that open
 * the `views` from here, then those of `groups`.
 */
export function keyRows(
  groups: readonly KeyGroup[],
  color: ModeColor,
  theme: Theme,
  views: readonly ModeDefinition[] = [],
): string[] {
  const ink = themeColor(theme, color);
  const table = (rows: readonly (readonly [string, string])[]): string[] =>
    grid(rows.map(([key, does]) => [`  ${paint(theme, ink, key)}`, does]));
  return [
    theme.bold("In every mode"),
    ...table([
      ...EVERYWHERE.slice(0, -1),
      ...switching(views),
      ...EVERYWHERE.slice(-1),
    ]),
    ...groups
      .map(({ title, keys }) => ({
        title,
        keys: keys.filter((key) => !key.everywhere),
      }))
      .filter(({ keys }) => keys.length > 0)
      .flatMap(({ title, keys }) => [
        "",
        theme.bold(title),
        ...table(keys.map((key) => [key.keys.join("  "), key.does])),
      ]),
  ];
}

/**
 * The `?` screen of a mode: every key of the screen it was opened from,
 * and on its last row which Orca runs, where somebody says. A text that
 * scrolls; `esc` is the one way back to that screen.
 */
export function keysScreen(
  title: string,
  color: ModeColor,
  groups: readonly KeyGroup[],
  about: string | undefined,
  views: readonly ModeDefinition[] = [],
): Screen {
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
    scroll,
    handleInput(data, mode) {
      const by = scrollKey(data);
      if (!by) return;
      scroll(by);
      mode.requestRender();
    },
    render(width, height, theme) {
      const [columns, rows] = shape(width, height);
      const frame = textBox(
        `${title} · keys`,
        keyRows(groups, color, theme, views),
        offset,
        theme,
        {
          width: columns,
          height: Math.max(0, rows - 1),
          accent: themeColor(theme, color),
          focused: true,
          ...(about ? { aside: [theme.fg("muted", about)] } : {}),
        },
      );
      room = frame.room;
      offset = frame.offset;
      return screenOf(
        frame.lines,
        hintRow([], ["esc back"], columns, theme),
        columns,
        rows,
      );
    },
  };
}
