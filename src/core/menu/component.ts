import { DynamicBorder, type Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Key,
  matchesKey,
  SelectList,
  type SelectListTheme,
  type TUI,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { padTo } from "../layout/api.ts";
import type { MenuChoices, MenuProperty } from "./types.ts";
import { choicesOf, type MenuPage, nextOption } from "./values.ts";

export type MenuOutcome =
  | { kind: "closed" }
  | { kind: "error"; error: unknown };

const MAX_VISIBLE = 10;
const MARK_ON = "[x]";
const MARK_OFF = "[ ]";
const TAB_HELP = "tab switch · ";
const LIST_HELP = "↑↓ navigate · ←→/space cycle · enter edit · esc close";
const GRID_HELP = "↑↓←→ navigate · space cycle · enter edit · esc close";
const DRILL_HELP = "↑↓ navigate · enter choose · esc back";

/**
 * Builds the settings menu component handed to `ctx.ui.custom()`.
 *
 * It holds the pages, one per tab, and a drill-in option list for the
 * highlighted property, in one component. Switching between them is internal
 * state, never a second `ctx.ui.custom()` session. With more than one page
 * a tab bar is drawn and tab / shift+tab switch pages, each keeping its own
 * cursor. On a list page ←→ cycle the value; on a grid page they move
 * between columns and only space cycles.
 *
 * A property with `dynamic` choices offers what the values on display give
 * it. Once a change is persisted, every such property left holding a value
 * it no longer offers is reset to its new default, through `onChange` like
 * the change itself.
 *
 * `initialValues` is trusted to be complete — one entry per declared property,
 * each a declared option value — and is rendered as-is; the caller computes it.
 * Persistence lives entirely in `onChange`, which is called before a new value
 * reaches the display: if it throws or its promise rejects, the change is
 * discarded, input stops, and the single outcome is `{ kind: "error" }`. Input
 * arriving while an asynchronous write is pending is queued and replayed once
 * it settles, so no keystroke is lost or applied to a stale value. Exactly
 * one outcome is ever delivered to `done`.
 */
export function createMenuComponent(params: {
  tui: TUI;
  theme: Theme;
  title: string;
  pages: MenuPage[];
  initialValues: Record<string, string>;
  onChange: (key: string, value: string) => void | Promise<void>;
  done: (outcome: MenuOutcome) => void;
}): Component & { dispose?(): void } {
  const { tui, theme, title, pages, initialValues, onChange, done } = params;

  const accent = (text: string) => theme.fg("accent", text);
  const muted = (text: string) => theme.fg("muted", text);
  const dim = (text: string) => theme.fg("dim", text);

  let finished = false;
  let pending = false;
  const queued: string[] = [];
  let view: "menu" | "drill" = "menu";
  // A Map, not a spread-cloned object: a property key like "__proto__" would
  // hit Object.prototype's setter instead of becoming an own entry.
  const values = new Map<string, string>(Object.entries(initialValues));
  let page = 0;
  const cursors = pages.map(() => ({ row: 0, column: 0 }));
  let drillProp: MenuProperty | null = null;
  let drillList: SelectList | null = null;

  const topBorder = new DynamicBorder(accent);
  const bottomBorder = new DynamicBorder(accent);

  const listTheme: SelectListTheme = {
    selectedPrefix: accent,
    selectedText: accent,
    description: muted,
    scrollInfo: dim,
    noMatch: () => theme.fg("dim", "  (no options)"),
  };

  const finish = (outcome: MenuOutcome): void => {
    if (finished) {
      return;
    }
    finished = true;
    done(outcome);
  };

  /** The highlighted property, or null on a page with no rows. */
  const highlighted = (): MenuProperty | null => {
    const { row, column } = cursors[page] ?? { row: 0, column: 0 };
    return pages[page]?.rows[row]?.cells[column] ?? null;
  };

  /** What `prop` offers beside the values on display. */
  const choices = (prop: MenuProperty): MenuChoices =>
    choicesOf(prop, (key) => values.get(key) ?? "");

  /**
   * Resets the first dynamic property whose value its choices dropped, and
   * goes on from there once that write landed: one write at a time, like
   * every other change.
   */
  const revalidate = (): void => {
    for (const prop of pages.flatMap((entry) =>
      entry.rows.flatMap((row) => row.cells),
    )) {
      if (prop.dynamic === undefined) continue;
      const offered = choices(prop);
      const value = values.get(prop.key);
      if (offered.options.some((option) => option.value === value)) continue;
      applyChange(prop, offered.default);
      return;
    }
  };

  /**
   * The write-failure contract: `onChange` persists first and the display only
   * follows once it returns normally or its promise resolves, so a failed
   * write leaves the shown value on the last persisted one.
   */
  const applyChange = (
    prop: MenuProperty,
    value: string,
    after: () => void = () => {},
  ): void => {
    let result: void | Promise<void>;
    try {
      result = onChange(prop.key, value);
    } catch (error) {
      finish({ kind: "error", error });
      return;
    }
    const commit = () => {
      values.set(prop.key, value);
      after();
      // A reset is itself a change, so this runs until nothing is stale.
      try {
        revalidate();
      } catch (error) {
        finish({ kind: "error", error });
      }
    };
    if (!(result instanceof Promise)) {
      commit();
      return;
    }
    pending = true;
    result.then(
      () => {
        pending = false;
        if (!finished) commit();
        tui.requestRender();
        replay();
      },
      (error: unknown) => {
        pending = false;
        finish({ kind: "error", error });
        tui.requestRender();
      },
    );
  };

  const cycleHighlighted = (): void => {
    const prop = highlighted();
    if (!prop) {
      return;
    }
    // A missing entry only happens when the caller breaks the completeness
    // contract; `nextOption` already defines an unknown current as "yield the
    // first option", so cycling delegates that case to it.
    applyChange(prop, nextOption(choices(prop), values.get(prop.key) ?? ""));
  };

  const enterDrill = (): void => {
    const prop = highlighted();
    if (!prop) {
      return;
    }
    const value = values.get(prop.key);
    const { options } = choices(prop);
    const items = options.map((option) => ({
      value: option.value,
      label: `${option.value === value ? MARK_ON : MARK_OFF} ${option.label}`,
      description: option.description,
    }));
    const list = new SelectList(items, MAX_VISIBLE, listTheme);
    list.setSelectedIndex(
      Math.max(
        0,
        options.findIndex((option) => option.value === value),
      ),
    );
    drillProp = prop;
    drillList = list;
    view = "drill";
  };

  const leaveDrill = (): void => {
    view = "menu";
    drillProp = null;
    drillList = null;
  };

  const chooseDrilled = (): void => {
    const prop = drillProp;
    const chosen = drillList?.getSelectedItem();
    if (!prop || !chosen) {
      return;
    }
    // Always persists, even when the chosen option is already the current one:
    // every drill-in choice is a save, and the write is idempotent.
    applyChange(prop, chosen.value, leaveDrill);
  };

  const moveRow = (delta: number): void => {
    const rows = pages[page]?.rows.length ?? 0;
    const cursor = cursors[page];
    if (rows === 0 || !cursor) return;
    cursor.row = (cursor.row + delta + rows) % rows;
    const cells = pages[page]?.rows[cursor.row]?.cells.length ?? 1;
    cursor.column = Math.min(cursor.column, cells - 1);
  };

  const moveColumn = (delta: number): void => {
    const cursor = cursors[page];
    const cells = pages[page]?.rows[cursor?.row ?? 0]?.cells.length ?? 0;
    if (!cursor || cells === 0) return;
    cursor.column = Math.max(0, Math.min(cells - 1, cursor.column + delta));
  };

  const tabBar = (width: number): string[] => {
    if (pages.length < 2) return [];
    const tabs = pages.map((entry, index) =>
      index === page
        ? accent(theme.bold(` ${entry.title} `))
        : muted(` ${entry.title} `),
    );
    return [padTo(` ${tabs.join(dim("│"))}`, width)];
  };

  /** The rows of the current page, windowed to `MAX_VISIBLE` around the cursor. */
  const pageLines = (width: number): string[] => {
    const current = pages[page];
    const cursor = cursors[page];
    if (!current || !cursor || current.rows.length === 0) {
      return [theme.fg("dim", "  (no properties)")];
    }
    const labelWidth = Math.max(
      ...current.rows.map((row) => visibleWidth(row.label)),
    );
    // Size each column to its widest option so the grid does not shift as
    // values change; the last column is not padded.
    const columnWidths = (current.columns ?? []).map((heading, index) =>
      Math.max(
        visibleWidth(heading),
        ...current.rows.flatMap(
          (row) =>
            row.cells[index]?.options.map((option) =>
              visibleWidth(option.value),
            ) ?? [],
        ),
      ),
    );
    const lines: string[] = [];
    if (current.columns) {
      lines.push(
        dim(
          `   ${" ".repeat(labelWidth)}  ${current.columns
            .map((heading, index) => padTo(heading, columnWidths[index] ?? 0))
            .join("  ")}`,
        ),
      );
    }
    const start = Math.max(
      0,
      Math.min(
        cursor.row - Math.floor(MAX_VISIBLE / 2),
        current.rows.length - MAX_VISIBLE,
      ),
    );
    const shown = current.rows.slice(start, start + MAX_VISIBLE);
    shown.forEach((row, offset) => {
      const selected = start + offset === cursor.row;
      const mark = selected ? accent("› ") : "  ";
      // The raw option value, not its label, and never a substitute of the
      // component's own: a caller that breaks the completeness contract sees
      // its entry verbatim rather than an invented default or blank.
      const value = (prop: MenuProperty) => String(values.get(prop.key));
      if (!current.columns) {
        const [prop] = row.cells;
        const text = `${row.label}: ${prop ? value(prop) : ""}`;
        lines.push(` ${mark}${selected ? accent(text) : text}`);
        return;
      }
      const cells = row.cells.map((prop, index) => {
        const last = index === row.cells.length - 1;
        const text = last
          ? value(prop)
          : padTo(value(prop), columnWidths[index] ?? 0);
        return selected && index === cursor.column
          ? theme.bg("selectedBg", accent(text))
          : text;
      });
      const label = padTo(row.label, labelWidth);
      lines.push(
        ` ${mark}${selected ? accent(label) : label}  ${cells.join("  ")}`,
      );
    });
    if (current.rows.length > MAX_VISIBLE) {
      lines.push(muted(`  (${cursor.row + 1}/${current.rows.length})`));
    }
    const description = highlighted()?.description;
    if (description) lines.push(muted(`  ${description}`));
    return lines.map((line) => truncateToWidth(line, width, ""));
  };

  const help = (): string => {
    const tabs = pages.length > 1 ? TAB_HELP : "";
    return ` ${dim(tabs + (pages[page]?.columns ? GRID_HELP : LIST_HELP))}`;
  };

  return {
    render: (width) => {
      const body =
        view === "drill" && drillList && drillProp
          ? [
              ` ${muted(drillProp.label)}`,
              ...drillList.render(width),
              ` ${dim(DRILL_HELP)}`,
            ]
          : [...tabBar(width), ...pageLines(width), help()];
      return [
        ...topBorder.render(width),
        truncateToWidth(` ${accent(theme.bold(title))}`, width, ""),
        ...body.map((line) => truncateToWidth(line, width, "")),
        ...bottomBorder.render(width),
      ];
    },
    invalidate: () => {
      topBorder.invalidate();
      bottomBorder.invalidate();
      drillList?.invalidate();
    },
    handleInput,
  };

  /** Feed what arrived during a write, stopping if another write starts. */
  function replay(): void {
    while (!pending && queued.length > 0) {
      handleInput(queued.shift() as string);
    }
  }

  function handleInput(data: string): void {
    if (finished) {
      return;
    }
    if (pending) {
      queued.push(data);
      return;
    }
    const isCancel =
      matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"));
    const grid = pages[page]?.columns !== undefined;
    if (view === "drill") {
      // ESC is view-dependent: it backs out of drill-in rather than closing.
      if (isCancel) {
        leaveDrill();
      } else if (matchesKey(data, Key.enter)) {
        chooseDrilled();
      } else {
        drillList?.handleInput(data);
      }
    } else if (isCancel) {
      finish({ kind: "closed" });
    } else if (matchesKey(data, Key.enter)) {
      enterDrill();
    } else if (matchesKey(data, Key.shift("tab"))) {
      page = (page - 1 + pages.length) % pages.length;
    } else if (matchesKey(data, Key.tab)) {
      page = (page + 1) % pages.length;
    } else if (matchesKey(data, Key.up)) {
      moveRow(-1);
    } else if (matchesKey(data, Key.down)) {
      moveRow(1);
    } else if (grid && matchesKey(data, Key.left)) {
      moveColumn(-1);
    } else if (grid && matchesKey(data, Key.right)) {
      moveColumn(1);
    } else if (
      matchesKey(data, Key.space) ||
      matchesKey(data, Key.left) ||
      matchesKey(data, Key.right)
    ) {
      cycleHighlighted();
    }
    tui.requestRender();
  }
}
