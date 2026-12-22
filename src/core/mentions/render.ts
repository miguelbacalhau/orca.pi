import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { LoadedFile } from "./load.ts";

/** The `customType` of the message that carries the loaded files. */
export const MENTIONS = "mentions";

export interface MentionsDetails {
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

/** Registers how the message with the loaded files draws. */
export function registerMentionsRenderer(
  pi: Pick<ExtensionAPI, "registerMessageRenderer">,
): void {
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
