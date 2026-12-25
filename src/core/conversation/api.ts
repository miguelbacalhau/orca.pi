/**
 * The conversation of another Pi, drawn as in Pi's own chat. `Conversation`
 * is the model: what that session saved, filled in with what its records say
 * meanwhile. `createConversationView` draws it, a window of it at a time, for
 * whoever has a screen. What only an extension's owner knows how to draw
 * comes in as `ConversationRenderers`. Pure: it registers nothing, starts
 * nothing and writes nothing.
 */
export {
  type Activity,
  Conversation,
  type ConversationSource,
  type Item,
  type Shown,
} from "./model.ts";
export {
  type ConversationRenderers,
  collectRenderers,
  type EntryJoin,
  type RendererRegistry,
} from "./renderers.ts";
export {
  type ConversationView,
  type ConversationViewOptions,
  createConversationView,
} from "./view.ts";
