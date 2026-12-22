import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPickerComponent, type PickerOutcome } from "./component.ts";
import { resolveSource } from "./options.ts";
import type { PickItem, PickOptions } from "./types.ts";

export type { PickItem, PickOptions, PickSource } from "./types.ts";

/**
 * Whether a command must do without the picker or the menu it would open:
 * outside the terminal it answers `line`, one line that says what to type or
 * where to go instead. Throws where there is nobody to tell.
 */
export function withoutTerminal(ctx: ExtensionContext, line: string): boolean {
  if (ctx.mode === "tui") return false;
  if (!ctx.hasUI)
    throw new Error(
      `${line} (requires TUI mode, but the current mode is "${ctx.mode}")`,
    );
  ctx.ui.notify(line, "info");
  return true;
}

export function pick(
  ctx: ExtensionContext,
  opts: PickOptions & { multi: true },
): Promise<PickItem[] | undefined>;
export function pick(
  ctx: ExtensionContext,
  opts: PickOptions & { multi?: false },
): Promise<PickItem | undefined>;
export function pick(
  ctx: ExtensionContext,
  opts: PickOptions,
): Promise<PickItem | PickItem[] | undefined>;
/**
 * Presents an interactive picker and resolves with what the user chose.
 *
 * Resolves with the highlighted item in single mode, the toggled set (possibly
 * empty) in multi mode, and `undefined` when the user cancels with ESC. It
 * rejects when called outside TUI mode — the error names the actual mode — and
 * when the option source fails, carrying that source's own error.
 */
export async function pick(
  ctx: ExtensionContext,
  opts: PickOptions,
): Promise<PickItem | PickItem[] | undefined> {
  if (ctx.mode !== "tui") {
    // Guarded before resolveSource so a function source is never invoked for a
    // picker that can never be shown.
    throw new Error(
      `pick() requires TUI mode, but the current mode is "${ctx.mode}"`,
    );
  }
  const multi = opts.multi ?? false;
  const items = resolveSource(opts.options);
  const outcome = await ctx.ui.custom<PickerOutcome>(
    (tui, theme, _keybindings, done) =>
      createPickerComponent({
        tui,
        theme,
        title: opts.title,
        items,
        multi,
        done,
      }),
  );
  if (outcome.kind === "cancelled") {
    return undefined;
  }
  if (outcome.kind === "error") {
    throw outcome.error;
  }
  return multi ? outcome.items : outcome.items[0];
}
