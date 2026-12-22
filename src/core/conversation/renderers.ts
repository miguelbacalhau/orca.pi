import type {
  EntryRenderer,
  ExtensionAPI,
  MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import type { ToolRenderers } from "../subagents/api.ts";

/** Where Pi's chat learns how an extension's messages and entries draw. */
export type RendererRegistry = Pick<
  ExtensionAPI,
  "registerMessageRenderer" | "registerEntryRenderer"
>;

/** How what an extension writes draws, for a conversation outside Pi's chat. */
export interface ConversationRenderers {
  messages: ReadonlyMap<string, MessageRenderer>;
  entries: ReadonlyMap<string, EntryRenderer>;
  /** Those of tools that are none of Pi's built-in ones. */
  tools: Readonly<Record<string, ToolRenderers>>;
}

/**
 * The renderers `register` hands to Pi's chat, which has no way to ask for
 * them back: one function registers them there and is collected here.
 */
export function collectRenderers(
  register: (registry: RendererRegistry) => void,
  tools: ConversationRenderers["tools"] = {},
): ConversationRenderers {
  const messages = new Map<string, MessageRenderer>();
  const entries = new Map<string, EntryRenderer>();
  register({
    registerMessageRenderer: (type, renderer) => {
      messages.set(type, renderer as MessageRenderer);
    },
    registerEntryRenderer: (type, renderer) => {
      entries.set(type, renderer as EntryRenderer);
    },
  });
  return { messages, entries, tools };
}
