import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { currentThought, fitThought } from "./thought.ts";

/** What the wiring asks of its surroundings. */
export interface ThinkingDeps {
  /** Whether the user has thinking hidden (Pi's `hideThinkingBlock`). */
  hidden(): boolean;
  /** How wide the terminal is. */
  columns(): number;
  /** Hears when the terminal's width changes, until what it returns is called. */
  onResize(listener: () => void): () => void;
}

const depsOf = (pi: ExtensionAPI): ThinkingDeps => ({
  // The settings of the session that runs, as Pi has them now.
  hidden: () => pi.getSettings().hideThinkingBlock ?? false,
  columns: () => process.stdout.columns ?? 80,
  onResize: (listener) => {
    process.stdout.on("resize", listener);
    return () => process.stdout.off("resize", listener);
  },
});

/** The columns Pi's working line has before its message: a margin on either side, the spinner and a space. */
const BESIDE = 4;

/**
 * Thinking that is hidden leaves nothing in the chat, and shows while the
 * model works: the current thought is Pi's working line, one row, replaced
 * by the next and gone when the reply ends, however it ends, or when another
 * message is put to the model in the middle of it.
 *
 * Whether thinking is hidden is the user's setting, which `ctrl+t` toggles
 * and Pi saves; no extension can set it. So nothing is shown twice: while it
 * is visible in the chat, the working line stays Pi's own. The setting is
 * read as a reply and each message of the model begin, so a toggle in the
 * middle of one shows from the next.
 */
export function wireThinking(
  pi: ExtensionAPI,
  deps: ThinkingDeps = depsOf(pi),
): void {
  let hidden = false;
  /** The thought on the working line; undefined while it is Pi's own. */
  let shown: string | undefined;
  /** Whether it is of the message that streams now. */
  let current = false;
  let ui: ExtensionContext["ui"] | undefined;
  /** Lets go of the terminal's resizes, while a reply is heard. */
  let unheard: (() => void) | undefined;

  const say = (thought: string) =>
    ui?.setWorkingMessage(fitThought(thought, deps.columns() - BESIDE));
  /** Pi's own working line is back. */
  const clear = () => {
    if (shown === undefined) return;
    shown = undefined;
    ui?.setWorkingMessage();
  };
  const rest = () => {
    unheard?.();
    unheard = undefined;
  };

  pi.on("session_start", (_event, ctx) => {
    shown = undefined;
    rest();
    if (ctx.mode !== "tui") return;
    // A hidden run of thinking then draws nothing, its spacing included.
    ctx.ui.setHiddenThinkingLabel("");
  });
  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ui = ctx.ui;
    hidden = deps.hidden();
    // Pi wraps the line it is given: a thought is cut again for a narrower terminal.
    unheard ??= deps.onResize(() => {
      if (shown !== undefined) say(shown);
    });
  });
  pi.on("message_start", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    ui = ctx.ui;
    const { role } = event.message;
    // What is put to the model begins another reply: its thought is not the last one's.
    if (role === "user" || role === "custom") clear();
    if (role !== "assistant") return;
    // A message Pi put to the model without saying so, as one that waited
    // for the turn's end, is the last entry by now: a reply goes on only
    // from a tool's result.
    if (!afterResult(ctx.sessionManager)) clear();
    current = false;
    hidden = deps.hidden();
    if (!hidden) clear();
  });
  pi.on("message_update", (event, ctx) => {
    if (ctx.mode !== "tui" || !hidden) return;
    if (event.message.role !== "assistant") return;
    const thought = currentThought(event.message.content);
    ui = ctx.ui;
    if (thought === undefined) {
      // The message had one and has none now: its provider began it anew.
      if (current) clear();
      current = false;
      return;
    }
    current = true;
    if (thought === shown) return;
    shown = thought;
    say(thought);
  });
  pi.on("session_compact", () => clear());
  pi.on("agent_end", (_event, ctx) => {
    if (ctx.mode === "tui") ui = ctx.ui;
    clear();
    rest();
  });
  pi.on("session_shutdown", () => rest());
}

export default function thinkingExtension(pi: ExtensionAPI): void {
  wireThinking(pi);
}

/** What of a session says where its chat ends. */
type Entries = Pick<
  ExtensionContext["sessionManager"],
  "getLeafEntry" | "getEntry"
>;

/**
 * Whether the last thing put to the model is a tool's result, past the
 * records that are no part of what it reads: a notice, a change of model.
 */
function afterResult(session: Entries): boolean {
  let entry = session.getLeafEntry();
  while (
    entry &&
    entry.type !== "message" &&
    entry.type !== "custom_message" &&
    entry.type !== "compaction" &&
    entry.type !== "branch_summary"
  )
    entry = entry.parentId ? session.getEntry(entry.parentId) : undefined;
  return entry?.type === "message" && entry.message.role === "toolResult";
}
