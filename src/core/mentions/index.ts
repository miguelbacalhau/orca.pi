import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  type ContentBlock,
  type Loaded,
  type LoadedFile,
  loadMentions,
} from "./load.ts";
import { isCommandLine, mentions } from "./parse.ts";

/** The `customType` of the message that carries the loaded files. */
const MENTIONS = "mentions";

interface MentionsDetails {
  files: LoadedFile[];
}

/** One transcript line for one loaded path; never its content. */
function describeFile(file: LoadedFile): string {
  const size =
    file.kind === "image"
      ? "image"
      : file.kind === "directory"
        ? `${file.lines} ${file.lines === 1 ? "entry" : "entries"}`
        : `${file.lines} ${file.lines === 1 ? "line" : "lines"}`;
  return `⎿ loaded ${file.path} (${size})${file.truncated ? " (truncated)" : ""}`;
}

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
    const loaded = await load(event.text, ctx);
    if (loaded.files.length === 0) {
      return { action: "continue" };
    }
    return {
      action: "transform",
      text: `${event.text}\n\n${loaded.text}`,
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

  pi.registerMessageRenderer<MentionsDetails>(
    MENTIONS,
    // Padded as pi pads its own messages, so the lines sit under the prompt.
    (message, options, theme) =>
      new Text(
        theme.fg(
          "muted",
          (message.details?.files ?? []).map(describeFile).join("\n"),
        ),
        options.outputPad,
        0,
      ),
  );
}
