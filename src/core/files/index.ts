import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { drawCalls } from "../shell/api.ts";
import { fileRenderers, writesFile, writtenFile } from "./render.ts";

/**
 * What the model writes and looks for in the chat: the writes and edits of a
 * reply are one row, `Write`, and each search is one, `Find`, `Grep` or
 * `List`; the diff, the file and what was found show when a row is opened.
 */
export default function filesExtension(pi: ExtensionAPI): void {
  drawCalls(pi, { counts: writesFile, note: writtenFile }, fileRenderers);
}
