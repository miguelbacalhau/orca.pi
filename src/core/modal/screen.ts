import type { ModeColor } from "../theme/api.ts";
import type {
  ModeContext,
  ModeDefinition,
  Screen,
  ScreenStack,
} from "./types.ts";

/** What a screen mode is built from: its identity and how to make its root. */
export interface ScreenModeSpec {
  name: string;
  entryKey?: string;
  color?: ModeColor;
  /** See `ModeDefinition.inRoom`. */
  inRoom?: boolean;
  /** A fresh root screen, made on every entry into the mode. */
  root: () => Screen;
  /** Runs before the root is entered. */
  onEnter?(mode: ModeContext): void;
  /** Runs after every screen has been unwound. */
  onExit?(mode: ModeContext): void;
}

/**
 * A mode whose view is a stack of screens drawn through `renderScreen`. The
 * top screen takes every keystroke and every frame; Escape asks it first,
 * then pops it, and from the root leaves the mode. Entering the mode starts
 * on a fresh root, and leaving unwinds whatever was pushed, so no detail
 * survives a visit. Between visits the stack is empty and a root is made on
 * demand, which keeps `current` total for a caller that renders or keys the
 * definition outside a visit.
 */
export function createScreenMode(
  spec: ScreenModeSpec,
): ModeDefinition & { screens: ScreenStack } {
  let stack: Screen[] = [];

  const top = (): Screen => {
    const current = stack.at(-1);
    if (current !== undefined) return current;
    const root = spec.root();
    stack = [root];
    return root;
  };

  const unwind = (mode: ModeContext): void => {
    while (stack.length > 0) {
      stack.pop()?.onExit?.(mode);
    }
  };

  const screens: ScreenStack = {
    get current() {
      return top();
    },
    get depth() {
      return Math.max(1, stack.length);
    },
    push(screen, mode) {
      top();
      stack.push(screen);
      screen.onEnter?.(mode);
      mode.requestRender();
    },
    pop(mode) {
      if (stack.length <= 1) return false;
      stack.pop()?.onExit?.(mode);
      mode.requestRender();
      return true;
    },
    reset(mode) {
      unwind(mode);
      const root = spec.root();
      stack = [root];
      root.onEnter?.(mode);
      mode.requestRender();
    },
  };

  const definition: ModeDefinition & { screens: ScreenStack } = {
    name: spec.name,
    screens,
    onEnter(mode) {
      spec.onEnter?.(mode);
      screens.reset(mode);
    },
    onExit(mode) {
      unwind(mode);
      spec.onExit?.(mode);
    },
    onEscape(mode) {
      if (top().onEscape?.(mode) === true) return true;
      return screens.pop(mode);
    },
    handleInput(data, mode) {
      top().handleInput(data, mode);
    },
    renderScreen(width, height, theme) {
      return top().render(width, height, theme);
    },
    scroller: () => top().scroll,
  };
  if (spec.entryKey !== undefined) definition.entryKey = spec.entryKey;
  if (spec.color !== undefined) definition.color = spec.color;
  if (spec.inRoom !== undefined) definition.inRoom = spec.inRoom;
  return definition;
}
