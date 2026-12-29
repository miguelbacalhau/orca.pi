import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RowSign } from "../notice/api.ts";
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

/** What was typed of `text`, without any mode's note. */
export function withoutNotes(text: string): string {
  let out = text;
  for (const { note } of modalRegistry().modes.values())
    if (note) out = out.replaceAll(under(note), "");
  return out;
}

/** The note of Discuss mode (`modes/discuss`): what is sent under it orders nothing. */
export const DISCUSS_NOTE =
  "Discuss only: talk this through and make no code changes.";

/**
 * Whether `text` was sent from Discuss mode. Asked of the text alone, so that
 * a session without modes, as a hub hosts one, knows it too.
 */
export const onlyDiscusses = (text: string): boolean =>
  text.includes(under(DISCUSS_NOTE));

/** The mark of a message that was sent from a mode with a note, in that mode's color. */
export function sentFrom(text: string): RowSign | undefined {
  const mode = [...modalRegistry().modes.values()].find(
    ({ note }) => note && text.includes(under(note)),
  );
  return mode && { glyph: "~", color: mode.color ?? "dim" };
}

/** Has a chat show what the user typed, without the note a mode put under it. */
export function hideNotes(
  registry: Pick<ExtensionAPI, "registerMarkdownTransformer">,
): void {
  registry.registerMarkdownTransformer(withoutNotes, {
    messageTypes: ["user"],
  });
}
