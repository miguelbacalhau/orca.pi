import type { ModeColor } from "../theme/api.ts";
import { keysScreen, offeredBy } from "./keys.ts";
import { viewModes } from "./registry.ts";
import type {
  ModeContext,
  ModeDefinition,
  Offered,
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
  /** What the `?` screen calls the mode. Default: its name, with a capital. */
  title?: string;
  /** Which Orca runs, for the last row of the `?` screen. */
  about?(): string | undefined;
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
 * survives a visit. `?` pushes the keys of the screen that is up, where it
 * declares them (`Screen.keys`). Between visits the stack is empty and a root is made on
 * demand, which keeps `current` total for a caller that renders or keys the
 * definition outside a visit.
 */
export function createScreenMode(
  spec: ScreenModeSpec,
): ModeDefinition & { screens: ScreenStack } {
  let stack: Screen[] = [];
  const nothing: Offered = new Map();
  /** What the frame on screen offered, of the screen that is up. */
  let offered = nothing;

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
    get offered() {
      return offered;
    },
    push(screen, mode) {
      top().onCover?.();
      offered = nothing;
      stack.push(screen);
      screen.onEnter?.(mode);
      mode.requestRender();
    },
    pop(mode) {
      if (stack.length <= 1) return false;
      stack.pop()?.onExit?.(mode);
      // The screen that is up again has not drawn the frame on screen.
      offered = nothing;
      top().onCover?.();
      mode.requestRender();
      return true;
    },
    reset(mode) {
      unwind(mode);
      offered = nothing;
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
      const screen = top();
      // The keys of the screen that is up, as it has them now.
      if (data === "?" && screen.keys) {
        screens.push(
          keysScreen(
            spec.title ??
              `${spec.name.slice(0, 1).toUpperCase()}${spec.name.slice(1)}`,
            spec.color ?? "accent",
            screen.keys(),
            spec.about?.(),
            viewModes(),
          ),
          mode,
        );
        return;
      }
      screen.handleInput(data, mode);
    },
    renderScreen(width, height, theme) {
      const screen = top();
      const lines = screen.render(width, height, theme);
      // After the frame, so that it is of what the frame drew selected.
      offered = offeredBy(screen.keys?.() ?? []);
      return lines;
    },
    scroller: () => top().scroll,
  };
  if (spec.entryKey !== undefined) definition.entryKey = spec.entryKey;
  if (spec.color !== undefined) definition.color = spec.color;
  if (spec.inRoom !== undefined) definition.inRoom = spec.inRoom;
  return definition;
}
