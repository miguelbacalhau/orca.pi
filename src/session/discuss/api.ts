import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** What the model reads under each message of the user's while the switch is on. */
export const DISCUSS_NOTE =
  "Discuss only: talk this through and make no code changes.";

/** Has the chat show a message as it was typed, without the note. */
export function hideDiscussNote(
  registry: Pick<ExtensionAPI, "registerMarkdownTransformer">,
): void {
  registry.registerMarkdownTransformer(
    (text) => text.replaceAll(`\n\n${DISCUSS_NOTE}`, ""),
    { messageTypes: ["user"] },
  );
}
