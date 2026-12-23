import {
  type ExtensionAPI,
  getSettingsListTheme,
} from "@earendil-works/pi-coding-agent";
import { modalRegistry } from "./registry.ts";

/**
 * The note a mode puts under what is sent from it (`ModeDefinition.note`). The
 * model reads it as part of the message. The input never holds it: whatever
 * puts a sent message back there goes through `withoutNotes`, so the mode that
 * sends it next decides anew.
 */
const under = (note: string) => `\n\n${note}`;

/** `text` with `note` under it, once. */
export function withNote(text: string, note: string): string {
  const typed = text.trimEnd();
  return typed.endsWith(under(note)) ? typed : typed + under(note);
}

/** `text` with every mode's note replaced by what `instead` says for the mode. */
function replaceNotes(text: string, instead: (mode: string) => string): string {
  let out = text;
  for (const { name, note } of modalRegistry().modes.values())
    if (note) out = out.replaceAll(under(note), () => instead(name));
  return out;
}

/** What was typed of `text`. */
export const withoutNotes = (text: string): string =>
  replaceNotes(text, () => "");

/** Has a chat show a dim `◆ <mode>` under a message in place of the note. */
export function markNotes(
  registry: Pick<ExtensionAPI, "registerMarkdownTransformer">,
): void {
  registry.registerMarkdownTransformer(
    (text) =>
      replaceNotes(
        text,
        (mode) => `\n\n${getSettingsListTheme().hint(`◆ ${mode}`)}`,
      ),
    { messageTypes: ["user"] },
  );
}
