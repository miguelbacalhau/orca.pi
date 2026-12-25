import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { rewriting } from "../answers/api.ts";
import { type ContentBlock, type Loaded, loadMentions } from "./load.ts";
import { isCommandLine, mentions } from "./parse.ts";
import {
  MENTIONS,
  type MentionsDetails,
  registerMentionsRenderer,
} from "./render.ts";

/** Load what `text` mentions, warning about what exists but would not load. */
async function load(text: string, ctx: ExtensionContext): Promise<Loaded> {
  const loaded = await loadMentions(mentions(text), ctx.cwd);
  if (loaded.skipped.length > 0) {
    ctx.ui.notify(
      `could not load ${loaded.skipped.map((path) => `@${path}`).join(", ")}: unreadable or binary`,
      "warning",
    );
  }
  return loaded;
}

/**
 * Files named with `@` are loaded into the request before the agent runs, as
 * pi's CLI does for `pi @file "…"`, so the model spends no `read` call on
 * them. The files travel in a `mentions` message of their own: the user's
 * prompt is untouched and the transcript shows what was typed, plus one dim
 * line per loaded file.
 *
 * A message submitted while the agent streams is queued before
 * `before_agent_start` is ever emitted (`core/agent-session.js`, the
 * `isStreaming` branch of `prompt`), so for those the `input` handler appends
 * the same `<file>` blocks to the text — the only hook pi offers on that
 * path. When idle it leaves the work to `before_agent_start`, so nothing is
 * loaded twice.
 *
 * Nothing is kept between prompts: the session is the only home of what was
 * loaded.
 */
export default function mentionsExtension(pi: ExtensionAPI): void {
  /**
   * Whether the idle input about to reach `before_agent_start` is one to
   * leave alone. `input` always precedes it within one `prompt` call, and is
   * the only place the source and the typed text — before any template
   * expansion — are known.
   */
  let ignoreNext = false;

  pi.on("input", async (event, ctx) => {
    const ignored = event.source === "extension" || isCommandLine(event.text);
    if (event.streamingBehavior === undefined) {
      ignoreNext = ignored;
      return { action: "continue" };
    }
    if (ignored) {
      return { action: "continue" };
    }
    // It is still what the user sent, with whatever question before them:
    // said of this arrival, before another with the same words can come.
    const rewritten = rewriting(event.text);
    const loaded = await load(event.text, ctx);
    if (loaded.files.length === 0) {
      return { action: "continue" };
    }
    const text = `${event.text}\n\n${loaded.text}`;
    rewritten(text);
    return {
      action: "transform",
      text,
      images: [...(event.images ?? []), ...loaded.images],
    };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const ignored = ignoreNext;
    ignoreNext = false;
    // A run a custom message starts (`triggerTurn`) has no prompt to scan.
    if (ignored || !("prompt" in event)) {
      return undefined;
    }
    const loaded = await load(event.prompt, ctx);
    if (loaded.files.length === 0) {
      return undefined;
    }
    const content: ContentBlock[] = [
      { type: "text", text: loaded.text },
      ...loaded.images,
    ];
    const details: MentionsDetails = { files: loaded.files };
    return {
      message: { customType: MENTIONS, content, display: true, details },
    };
  });

  registerMentionsRenderer(pi);
}
