import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";

/**
 * What a mode is handed on every keypress: the session context plus the three
 * operations only the editor can perform on a mode's behalf.
 */
export interface ModeContext {
  ctx: ExtensionContext;
  /** Switch to a registered mode by name; throws on unknown name. */
  switchTo(name: string): void;
  /** Forward `data` to the stock editor path (base ?? super chain). */
  passthrough(data: string): void;
  requestRender(): void;
}

/** A mode as registered by the substrate itself or by a sibling extension. */
export interface ModeDefinition {
  /** Unique lowercase id; the indicator renders it uppercased. */
  name: string;
  /** Single printable char that enters this mode from normal mode. */
  entryKey?: string;
  onEnter?(mode: ModeContext): void;
  handleInput(data: string, mode: ModeContext): void;
  /** Surface replacing the editor body; omit to render the stock editor. */
  render?(width: number, theme: Theme): string[];
}

/** A `:`-prefixed command line entry, dispatched by name from cmd mode. */
export interface CommandDefinition {
  /** Command name without the ":" prefix. */
  name: string;
  description?: string;
  execute(args: string, ctx: ExtensionContext): void | Promise<void>;
}
