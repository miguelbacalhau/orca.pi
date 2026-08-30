import { DynamicBorder, type Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  Key,
  matchesKey,
  SelectList,
  type SelectListTheme,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import type { MenuProperty } from "./types.ts";
import { nextOption } from "./values.ts";

export type MenuOutcome =
  | { kind: "closed" }
  | { kind: "error"; error: unknown };

const MAX_VISIBLE = 10;
const MARK_ON = "[x]";
const MARK_OFF = "[ ]";
const MENU_HELP = "↑↓ navigate • ←→/space cycle • enter edit • esc close";
const DRILL_HELP = "↑↓ navigate • enter choose • esc back";

/**
 * Builds the settings menu component handed to `ctx.ui.custom()`.
 *
 * It holds two views in one component: the property list, where a value is
 * cycled in place, and a drill-in option list for the highlighted property.
 * Switching between them is internal state, never a second `ctx.ui.custom()`
 * session.
 *
 * `initialValues` is trusted to be complete — one entry per declared property,
 * each a declared option value — and is rendered as-is; the caller computes it.
 * Persistence lives entirely in `onChange`, which is called before a new value
 * reaches the display: if it throws, the change is discarded, input stops, and
 * the single outcome is `{ kind: "error" }`. Exactly one outcome is ever
 * delivered to `done`.
 */
export function createMenuComponent(params: {
  tui: TUI;
  theme: Theme;
  title: string;
  properties: MenuProperty[];
  initialValues: Record<string, string>;
  onChange: (key: string, value: string) => void;
  done: (outcome: MenuOutcome) => void;
}): Component & { dispose?(): void } {
  const { tui, theme, title, properties, initialValues, onChange, done } =
    params;

  const accent = (text: string) => theme.fg("accent", text);
  const muted = (text: string) => theme.fg("muted", text);
  const dim = (text: string) => theme.fg("dim", text);

  let finished = false;
  let view: "menu" | "drill" = "menu";
  // A Map, not a spread-cloned object: a property key like "__proto__" would
  // hit Object.prototype's setter instead of becoming an own entry.
  const values = new Map<string, string>(Object.entries(initialValues));
  let drillProp: MenuProperty | null = null;
  let drillList: SelectList | null = null;

  const container = new Container();
  const topBorder = new DynamicBorder(accent);
  const bottomBorder = new DynamicBorder(accent);
  const titleText = new Text(accent(theme.bold(title)), 1, 0);
  const drillTitleText = new Text("", 1, 0);
  const menuHelpText = new Text(dim(MENU_HELP), 1, 0);
  const drillHelpText = new Text(dim(DRILL_HELP), 1, 0);

  const listTheme: SelectListTheme = {
    selectedPrefix: accent,
    selectedText: accent,
    description: muted,
    scrollInfo: dim,
    // SelectList's own empty-state string says "No matching commands", which
    // is wrong here; option sets are never empty, so this only guards a menu
    // over zero properties.
    noMatch: () => theme.fg("warning", "  no properties"),
  };

  /**
   * `SelectList` exposes no way to replace its items, so every value change
   * builds a fresh instance and restores the highlight explicitly.
   */
  const buildMenuList = (highlightIndex: number): SelectList => {
    const items = properties.map((prop) => ({
      value: prop.key,
      // The raw option value, not its label, and never a substitute of the
      // component's own: the menu line shows the caller's entry for the key
      // verbatim, so a caller that breaks the completeness contract sees that
      // rather than an invented default or blank.
      label: `${prop.label}: ${values.get(prop.key)}`,
      description: prop.description,
    }));
    const list = new SelectList(items, MAX_VISIBLE, listTheme);
    list.setSelectedIndex(highlightIndex);
    return list;
  };

  let menuList = buildMenuList(0);

  const rebuildContainer = (): void => {
    container.clear();
    container.addChild(topBorder);
    container.addChild(titleText);
    if (view === "drill" && drillList) {
      container.addChild(drillTitleText);
      container.addChild(drillList);
      container.addChild(drillHelpText);
    } else {
      container.addChild(menuList);
      container.addChild(menuHelpText);
    }
    container.addChild(bottomBorder);
  };

  const rebuildMenuList = (highlightIndex: number): void => {
    menuList = buildMenuList(highlightIndex);
    rebuildContainer();
  };

  const finish = (outcome: MenuOutcome): void => {
    if (finished) {
      return;
    }
    finished = true;
    done(outcome);
  };

  /**
   * The highlighted property and its index. Menu items map 1:1 onto
   * `properties` (there is no filtering), so the item's index is also the
   * highlight index to restore after a rebuild.
   */
  const highlighted = (): { prop: MenuProperty; index: number } | null => {
    const item = menuList.getSelectedItem();
    if (!item) {
      return null;
    }
    const index = properties.findIndex((prop) => prop.key === item.value);
    const prop = properties[index];
    return prop ? { prop, index } : null;
  };

  /**
   * The write-failure contract: `onChange` persists first and the display only
   * follows once it returns normally, so a failed write leaves the shown value
   * on the last persisted one.
   */
  const applyChange = (prop: MenuProperty, value: string): boolean => {
    try {
      onChange(prop.key, value);
    } catch (error) {
      finish({ kind: "error", error });
      return false;
    }
    values.set(prop.key, value);
    return true;
  };

  const cycleHighlighted = (): void => {
    const current = highlighted();
    if (!current) {
      return;
    }
    // A missing entry only happens when the caller breaks the completeness
    // contract; `nextOption` already defines an unknown current as "yield the
    // first option", so cycling delegates that case to it.
    const next = nextOption(current.prop, values.get(current.prop.key) ?? "");
    if (applyChange(current.prop, next)) {
      rebuildMenuList(current.index);
    }
  };

  const enterDrill = (): void => {
    const current = highlighted();
    if (!current) {
      return;
    }
    const { prop } = current;
    const value = values.get(prop.key);
    const items = prop.options.map((option) => ({
      value: option.value,
      label: `${option.value === value ? MARK_ON : MARK_OFF} ${option.label}`,
      description: option.description,
    }));
    const list = new SelectList(items, MAX_VISIBLE, listTheme);
    list.setSelectedIndex(
      Math.max(
        0,
        prop.options.findIndex((option) => option.value === value),
      ),
    );
    drillProp = prop;
    drillList = list;
    drillTitleText.setText(muted(prop.label));
    view = "drill";
    rebuildContainer();
  };

  const leaveDrill = (): void => {
    view = "menu";
    drillProp = null;
    drillList = null;
    rebuildContainer();
  };

  const chooseDrilled = (): void => {
    const prop = drillProp;
    const chosen = drillList?.getSelectedItem();
    if (!prop || !chosen) {
      return;
    }
    const index = Math.max(0, properties.indexOf(prop));
    // Always persists, even when the chosen option is already the current one:
    // every drill-in choice is a save, and the write is idempotent.
    if (!applyChange(prop, chosen.value)) {
      return;
    }
    view = "menu";
    drillProp = null;
    drillList = null;
    rebuildMenuList(index);
  };

  rebuildContainer();

  return {
    render: (width) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput: (data: string) => {
      if (finished) {
        return;
      }
      const isCancel =
        matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"));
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
      } else if (
        matchesKey(data, Key.left) ||
        matchesKey(data, Key.right) ||
        matchesKey(data, Key.space)
      ) {
        cycleHighlighted();
      } else {
        menuList.handleInput(data);
      }
      tui.requestRender();
    },
  };
}
