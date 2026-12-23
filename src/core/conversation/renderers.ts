import type {
  EntryRenderer,
  ExtensionAPI,
  MarkdownTransformer,
  MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import type { ToolRenderers } from "../subagents/api.ts";

/** Where Pi's chat learns how an extension's messages and entries draw. */
export type RendererRegistry = Pick<
  ExtensionAPI,
  | "registerMessageRenderer"
  | "registerEntryRenderer"
  | "registerMarkdownTransformer"
>;

/** How what an extension writes draws, for a conversation outside Pi's chat. */
export interface ConversationRenderers {
  messages: ReadonlyMap<string, MessageRenderer>;
  entries: ReadonlyMap<string, EntryRenderer>;
  /** What a message of the user's goes through before it is drawn. */
  user: MarkdownTransformer[];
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
  const user: MarkdownTransformer[] = [];
  register({
    registerMessageRenderer: (type, renderer) => {
      messages.set(type, renderer as MessageRenderer);
    },
    registerEntryRenderer: (type, renderer) => {
      entries.set(type, renderer as EntryRenderer);
    },
    registerMarkdownTransformer: (transformer, options) => {
      if (options?.messageTypes?.includes("user")) user.push(transformer);
    },
  });
  return { messages, entries, user, tools };
}
