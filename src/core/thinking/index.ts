import {
  type ExtensionAPI,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { currentThought, fitThought } from "./thought.ts";

/** What the wiring asks of its surroundings. */
export interface ThinkingDeps {
  /** Whether the user has thinking hidden (Pi's `hideThinkingBlock`), for a session in `cwd`. */
  hidden(cwd: string): boolean;
  /** How wide the terminal is. */
  columns(): number;
}

const DEPS: ThinkingDeps = {
  hidden: (cwd) => SettingsManager.create(cwd).getHideThinkingBlock(),
  columns: () => process.stdout.columns ?? 80,
};

/** The columns Pi's working line has before its message: a margin on either side, the spinner and a space. */
const BESIDE = 4;

/**
 * Thinking that is hidden leaves nothing in the chat, and shows while the
 * model works: the current thought is Pi's working line, one row, replaced
 * by the next and gone when the reply ends, however it ends.
 *
 * Whether thinking is hidden is the user's setting, which `ctrl+t` toggles
 * and Pi saves; no extension can set it. So nothing is shown twice: while it
 * is visible in the chat, the working line stays Pi's own. The setting is
 * read as a reply and each message of the model begin, so a toggle in the
 * middle of one shows from the next.
 */
export function wireThinking(
  pi: ExtensionAPI,
  deps: ThinkingDeps = DEPS,
): void {
  let hidden = false;
  /** The thought on the working line; undefined while it is Pi's own. */
  let shown: string | undefined;

  pi.on("session_start", (_event, ctx) => {
    shown = undefined;
    if (ctx.mode !== "tui") return;
    // A hidden run of thinking then draws nothing, its spacing included.
    ctx.ui.setHiddenThinkingLabel("");
  });
  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode === "tui") hidden = deps.hidden(ctx.cwd);
  });
  pi.on("message_start", (event, ctx) => {
    if (ctx.mode !== "tui" || event.message.role !== "assistant") return;
    hidden = deps.hidden(ctx.cwd);
    if (!hidden && shown !== undefined) {
      shown = undefined;
      ctx.ui.setWorkingMessage();
    }
  });
  pi.on("message_update", (event, ctx) => {
    if (ctx.mode !== "tui" || !hidden) return;
    if (event.message.role !== "assistant") return;
    const thought = currentThought(event.message.content);
    if (thought === undefined || thought === shown) return;
    shown = thought;
    ctx.ui.setWorkingMessage(fitThought(thought, deps.columns() - BESIDE));
  });
  pi.on("agent_end", (_event, ctx) => {
    if (shown === undefined) return;
    shown = undefined;
    if (ctx.mode === "tui") ctx.ui.setWorkingMessage();
  });
}

export default function thinkingExtension(pi: ExtensionAPI): void {
  wireThinking(pi);
}
