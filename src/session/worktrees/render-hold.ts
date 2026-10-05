import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

/** Widget key used for the one synchronous probe that hands over the TUI. */
const PROBE_KEY = "worktree-render-hold";

/**
 * The longest a hold may last. A switch that needs the user mid-way (pi's
 * trust or missing-cwd prompt) must not sit behind a frozen screen, so the
 * hold lets go on its own well before anyone would think pi hung.
 */
const MAX_HOLD_MS = 2000;

/** The protected frame writer every render path (throttled or forced) ends in. */
type Renderer = TUI & { doRender(): void };

/**
 * Freezes terminal output until the returned release is called, then draws
 * one frame of whatever the screen has become.
 *
 * A `switchSession` repaints in stages: pi resets the extension header,
 * footer, and editor to its defaults, re-renders the transcript, then the
 * re-imported extension installs its own UI again. Each stage lands in its
 * own frame, and since the header is the first line, each is a full clear
 * and redraw — the flicker. The TUI outlives the runtime swap, so muting its
 * `doRender` across the swap collapses those frames into one.
 *
 * pi hands extensions the TUI only through factories; a widget factory is
 * called synchronously, so setting and immediately clearing one reaches it
 * without ever drawing the widget. Release is idempotent.
 */
export function holdRender(ui: ExtensionUIContext): () => void {
  let probed: TUI | undefined;
  ui.setWidget(PROBE_KEY, (tui) => {
    probed = tui;
    return { render: () => [], invalidate: () => {} };
  });
  ui.setWidget(PROBE_KEY, undefined);
  if (probed === undefined) return () => {};

  const tui = probed as Renderer;
  const doRender = Reflect.get(
    Object.getPrototypeOf(tui) as object,
    "doRender",
  ) as Renderer["doRender"];
  tui.doRender = () => {};

  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    clearTimeout(timer);
    tui.doRender = doRender;
    tui.requestRender();
  };
  const timer = setTimeout(release, MAX_HOLD_MS);
  return release;
}
