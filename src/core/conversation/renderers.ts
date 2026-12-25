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
  /** Entries that draw as one when they follow one another, by their type. */
  joins?: ReadonlyMap<string, EntryJoin>;
}

/**
 * Entries of one type that draw as one row when nothing that is drawn lies
 * between them, as a build's finished phases: the first of them is drawn
 * with what `join` makes of all, the others draw nothing.
 */
export interface EntryJoin {
  /** Whether an entry with this data is one of those. */
  joins(data: unknown): boolean;
  /** The data of the one entry drawn for these, in their order: two or more. */
  join(data: readonly unknown[]): unknown;
  /**
   * They are one row also across what the model does by itself: its replies,
   * their calls, and a message put to it that shows nothing. Whatever else is
   * drawn still parts them.
   */
  across?: boolean;
}

/**
 * The renderers `register` hands to Pi's chat, which has no way to ask for
 * them back: one function registers them there and is collected here.
 */
export function collectRenderers(
  register: (registry: RendererRegistry) => void,
  tools: ConversationRenderers["tools"] = {},
  joins?: ConversationRenderers["joins"],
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
  return { messages, entries, user, tools, ...(joins ? { joins } : {}) };
}
