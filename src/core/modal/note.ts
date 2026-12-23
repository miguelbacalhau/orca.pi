import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { chip } from "../notice/api.ts";
import { modalRegistry } from "./registry.ts";
import type { ModeDefinition } from "./types.ts";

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

/** The mode whose note `text` has, if one does. */
const notedMode = (text: string): ModeDefinition | undefined =>
  [...modalRegistry().modes.values()].find(
    ({ note }) => note && text.includes(under(note)),
  );

/**
 * Whether `text` starts as a plain paragraph, which can follow the chip on the
 * next row. Anything else (a list, a fence, a table, a rule, or a paragraph
 * that a row of `=` or `-` under it makes a heading) would be read with the
 * chip's row as one block, and gets an empty row between.
 */
const startsPlain = (text: string): boolean =>
  /^[\p{L}"'(¿¡@]|^\p{N}+(?![\p{N}.)])/u.test(text) &&
  !/^ {0,3}(?:=+|-+)[ \t]*$/m.test(text.split(/\n[ \t]*\n/, 1)[0] ?? "");

/**
 * Has a chat lead every message of the user's with a chip that names the mode
 * it was sent from, in that mode's color, and then says `user`, where other
 * rows name a model. The mode is the one whose note the message has, which the
 * chip replaces, or else insert.
 */
export function markMessages(
  registry: Pick<ExtensionAPI, "registerMarkdownTransformer">,
): void {
  registry.registerMarkdownTransformer(
    (text) => {
      const { theme, modes } = modalRegistry();
      const { name, color } = notedMode(text) ?? modes.get("insert") ?? {};
      const typed = withoutNotes(text);
      if (!theme || !name || !color) return typed;
      const lead = `${chip(theme, { name, color })} ${theme.fg("dim", "user")}`;
      return `${lead}${startsPlain(typed) ? "\n" : "\n\n"}${typed}`;
    },
    { messageTypes: ["user"] },
  );
}
