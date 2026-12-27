import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type RowSource, renderList } from "../notice/api.ts";
import { TOOL_COLOR } from "../theme/api.ts";
import type { LoadedFile } from "./load.ts";

/** The `customType` of the message that carries the loaded files. */
export const MENTIONS = "mentions";

export interface MentionsDetails {
  files: LoadedFile[];
}

/** The voice of what a prompt brought in by naming it. */
const FILE: RowSource = { name: "File", color: TOOL_COLOR };

/** One loaded path as its row says it; never its content. */
function describeFile(file: LoadedFile) {
  const size =
    file.kind === "image"
      ? "image"
      : file.kind === "directory"
        ? `${file.lines} ${file.lines === 1 ? "entry" : "entries"}`
        : `${file.lines} ${file.lines === 1 ? "line" : "lines"}`;
  return {
    text: file.path,
    file: true,
    // Not all of a file that is cut reached the model.
    details: file.truncated ? [size, "only its start was loaded"] : [size],
  };
}

/** Registers how the message with the loaded files draws. */
export function registerMentionsRenderer(
  pi: Pick<ExtensionAPI, "registerMessageRenderer">,
): void {
  pi.registerMessageRenderer<MentionsDetails>(
    MENTIONS,
    (message, options, theme) =>
      renderList(
        theme,
        FILE,
        (message.details?.files ?? []).map(describeFile),
        "files",
        options.expanded,
        options.outputPad,
      ),
  );
}
