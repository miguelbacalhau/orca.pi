import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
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

/** The name of the mode that `text` was sent from, where its note says so. */
export const sentFrom = (text: string): string | undefined =>
  [...modalRegistry().modes.values()].find(
    ({ note }) => note && text.includes(under(note)),
  )?.name;

/** Has a chat show what the user typed, without the note a mode put under it. */
export function hideNotes(
  registry: Pick<ExtensionAPI, "registerMarkdownTransformer">,
): void {
  registry.registerMarkdownTransformer(withoutNotes, {
    messageTypes: ["user"],
  });
}
