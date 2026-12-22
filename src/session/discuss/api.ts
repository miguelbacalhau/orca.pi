/**
 * The session's discuss mode: whether it is on (`discussing`), what a command
 * that changes something runs in (`runChange`), how other work in flight is known (`trackCall`,
 * `trackCommand`), how a reading tool is let through (`allowInDiscussion`) and told from the others (`mayChange`), and how the mode follows
 * a session that is replaced (`carryDiscussion`).
 */
export {
  allowInDiscussion,
  carryDiscussion,
  type Discussion,
  discussing,
  mayChange,
  runChange,
  trackCall,
  trackCommand,
} from "./store.ts";
