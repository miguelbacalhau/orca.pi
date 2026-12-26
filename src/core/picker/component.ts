import { DynamicBorder, type Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  decodeKittyPrintable,
  Key,
  Loader,
  matchesKey,
  SelectList,
  type SelectListTheme,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import { filterItems } from "./filter.ts";
import { selectedItems, toggleValue } from "./selection.ts";
import type { PickItem } from "./types.ts";

export type PickerOutcome =
  | { kind: "picked"; items: PickItem[] }
  | { kind: "cancelled" }
  | { kind: "error"; error: unknown };

const MAX_VISIBLE = 10;
const MARK_ON = "[x]";
const MARK_OFF = "[ ]";
const FILTER_PLACEHOLDER = "type to filter";
const LOADING_HELP = "esc cancel";
const SINGLE_HELP = "↑↓ navigate · enter select · esc cancel";
const MULTI_HELP = "↑↓ navigate · tab toggle · enter confirm · esc cancel";

/**
 * Builds the picker component handed to `ctx.ui.custom()`.
 *
 * It renders a loading state until the already-started `items` promise
 * settles, then a `SelectList` over the filtered items. ESC cancels in both
 * states; a rejected `items` promise reports the `error` outcome. Exactly one
 * outcome is ever delivered to `done`.
 */
export function createPickerComponent(params: {
  tui: TUI;
  theme: Theme;
  title: string;
  items: Promise<PickItem[]>;
  multi: boolean;
  done: (outcome: PickerOutcome) => void;
}): Component & { dispose?(): void } {
  const { tui, theme, title, items, multi, done } = params;

  const accent = (text: string) => theme.fg("accent", text);
  const muted = (text: string) => theme.fg("muted", text);
  const dim = (text: string) => theme.fg("dim", text);

  let finished = false;
  let state: "loading" | "list" = "loading";
  let query = "";
  let allItems: PickItem[] = [];
  let selectedValues: ReadonlySet<string> = new Set<string>();
  let displayItems: PickItem[] = [];
  let selectList: SelectList | null = null;

  const container = new Container();
  const topBorder = new DynamicBorder(accent);
  const bottomBorder = new DynamicBorder(accent);
  const titleText = new Text(accent(theme.bold(title)), 1, 0);
  const queryText = new Text(dim(FILTER_PLACEHOLDER), 1, 0);
  const helpText = new Text(dim(multi ? MULTI_HELP : SINGLE_HELP), 1, 0);
  const loadingHelpText = new Text(dim(LOADING_HELP), 1, 0);
  const loader = new Loader(tui, accent, muted, "Loading…");

  const listTheme: SelectListTheme = {
    selectedPrefix: accent,
    selectedText: accent,
    description: muted,
    scrollInfo: dim,
    // SelectList's own empty-state string says "No matching commands", which
    // is wrong for a generic picker, so the text is supplied here instead.
    noMatch: () => theme.fg("dim", "  (no matching items)"),
  };

  const finish = (outcome: PickerOutcome): void => {
    if (finished) {
      return;
    }
    finished = true;
    loader.stop();
    done(outcome);
  };

  const rebuildContainer = (): void => {
    container.clear();
    container.addChild(topBorder);
    container.addChild(titleText);
    if (state === "loading") {
      container.addChild(loader);
      container.addChild(loadingHelpText);
    } else {
      container.addChild(queryText);
      if (selectList) {
        container.addChild(selectList);
      }
      container.addChild(helpText);
    }
    container.addChild(bottomBorder);
  };

  /**
   * Rebuilds the list from the current query and toggle state. `SelectList`
   * exposes no way to replace its items, so a fresh instance is built and the
   * highlight restored explicitly.
   */
  const rebuildList = (highlightIndex = 0): void => {
    const filtered = filterItems(allItems, query);
    displayItems = multi
      ? filtered.map((item) => ({
          ...item,
          label: `${selectedValues.has(item.value) ? MARK_ON : MARK_OFF} ${item.label}`,
        }))
      : filtered;
    selectList = new SelectList(displayItems, MAX_VISIBLE, listTheme);
    selectList.setSelectedIndex(highlightIndex);
    queryText.setText(
      dim(query === "" ? FILTER_PLACEHOLDER : `filter: ${query}`),
    );
    rebuildContainer();
  };

  const confirm = (): void => {
    if (multi) {
      finish({
        kind: "picked",
        items: selectedItems(allItems, selectedValues),
      });
      return;
    }
    const current = selectList?.getSelectedItem();
    if (!current) {
      return;
    }
    finish({ kind: "picked", items: [current] });
  };

  const toggleHighlighted = (): void => {
    const current = selectList?.getSelectedItem();
    if (!current) {
      return;
    }
    const highlightIndex = displayItems.indexOf(current);
    selectedValues = toggleValue(selectedValues, current.value);
    rebuildList(Math.max(0, highlightIndex));
  };

  rebuildContainer();

  items.then(
    (resolved) => {
      if (finished) {
        return;
      }
      loader.stop();
      allItems = resolved;
      state = "list";
      rebuildList();
      tui.requestRender();
    },
    (error: unknown) => {
      finish({ kind: "error", error });
    },
  );

  return {
    render: (width) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput: (data: string) => {
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
        finish({ kind: "cancelled" });
        tui.requestRender();
        return;
      }
      if (state === "loading") {
        return;
      }
      if (matchesKey(data, Key.enter)) {
        confirm();
      } else if (matchesKey(data, Key.tab)) {
        if (multi) {
          toggleHighlighted();
        }
      } else if (matchesKey(data, Key.backspace)) {
        if (query.length > 0) {
          query = dropLastCodePoint(query);
          rebuildList();
        }
      } else {
        const printable = decodePrintable(data);
        if (printable === undefined) {
          selectList?.handleInput(data);
        } else {
          query += printable;
          rebuildList();
        }
      }
      tui.requestRender();
    },
    dispose: () => {
      loader.stop();
    },
  };
}

/**
 * The text a key event types, or `undefined` when it is a control sequence.
 *
 * Pi's terminal negotiates the Kitty keyboard protocol and falls back to
 * xterm's `modifyOtherKeys` when the terminal has no Kitty support, so a plain
 * letter can arrive in three encodings. pi-tui's own editors call its internal
 * `decodePrintableKey` for this; that helper is not part of the package's
 * public entry point, so the same three cases are handled here in the same
 * order: Kitty CSI-u, then `modifyOtherKeys`, then raw bytes.
 */
function decodePrintable(data: string): string | undefined {
  // A paste, which the terminal marks: its first line, as text.
  const [open, close] = ["\x1b[200~", "\x1b[201~"];
  if (data.startsWith(open) && data.endsWith(close)) {
    const pasted = data.slice(open.length, -close.length);
    const [line = ""] = pasted.trim().split(/\r\n|[\r\n]/);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: what a filter cannot hold.
    return line.replace(/[\x00-\x1f\x7f]/g, " ");
  }
  return (
    decodeKittyPrintable(data) ??
    decodeModifyOtherKeysPrintable(data) ??
    asPlainPrintable(data)
  );
}

/**
 * The text without its final Unicode code point. Iterating the string yields
 * code points, so an astral character (emoji, rarer CJK) is removed whole
 * rather than leaving the unpaired surrogate `slice(0, -1)` would.
 */
function dropLastCodePoint(text: string): string {
  const codePoints = Array.from(text);
  codePoints.pop();
  return codePoints.join("");
}

/** Opening of `CSI 27 ; <modifiers> ; <codepoint> ~`; modifiers are 1-indexed. */
const MODIFY_OTHER_KEYS_PREFIX = "\u001b[27;";
const MODIFY_OTHER_KEYS_SUFFIX = "~";
const SHIFT_MODIFIER = 1;
/** Caps Lock and Num Lock carry no typing intent and are masked off. */
const LOCK_MODIFIERS = 64 + 128;
const MAX_CODEPOINT = 0x10ffff;
const DIGITS = /^\d+$/;

/**
 * Text typed under xterm's `modifyOtherKeys` encoding. Only unmodified and
 * shifted keys type text; anything with alt, ctrl, or super is a shortcut.
 */
function decodeModifyOtherKeysPrintable(data: string): string | undefined {
  if (
    !data.startsWith(MODIFY_OTHER_KEYS_PREFIX) ||
    !data.endsWith(MODIFY_OTHER_KEYS_SUFFIX)
  ) {
    return undefined;
  }
  const fields = data
    .slice(MODIFY_OTHER_KEYS_PREFIX.length, -MODIFY_OTHER_KEYS_SUFFIX.length)
    .split(";");
  if (fields.length !== 2) {
    return undefined;
  }
  const modifierValue = parseDigits(fields[0]);
  const codepoint = parseDigits(fields[1]);
  if (modifierValue === undefined || codepoint === undefined) {
    return undefined;
  }
  const modifier = (modifierValue - 1) & ~LOCK_MODIFIERS;
  if ((modifier & ~SHIFT_MODIFIER) !== 0) {
    return undefined;
  }
  if (codepoint < 32 || codepoint === 0x7f || codepoint > MAX_CODEPOINT) {
    return undefined;
  }
  return String.fromCodePoint(codepoint);
}

function parseDigits(text: string | undefined): number | undefined {
  if (text === undefined || !DIGITS.test(text)) {
    return undefined;
  }
  return Number.parseInt(text, 10);
}

/**
 * Legacy (non-Kitty) printable input: anything holding a control character —
 * C0, DEL, or C1 — is a key sequence, not text. Mirrors the check pi-tui's own
 * `Input` component applies after its Kitty CSI-u decode.
 */
function asPlainPrintable(data: string): string | undefined {
  if (data.length === 0) {
    return undefined;
  }
  for (const char of data) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return undefined;
    }
  }
  return data;
}
