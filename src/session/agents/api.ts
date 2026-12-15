/**
 * The session's side of subagents: what a spawn from this session inherits
 * (`spawnOptions`), the session's id as spawns record it, the log root every
 * recording of the repository goes to (`logs`, `logRoot`, `refreshLogRoot`),
 * where its live agents are read from, and the agents voice in the chat.
 */
export {
  ensureLogRoot,
  logRoot,
  logs,
  refreshLogRoot,
  type SessionLogs,
} from "./logs.ts";
export { AGENTS, elapsed, TRANSCRIPT_HINT } from "./notice.ts";
export { type AgentsSource, liveSource } from "./source.ts";
export { sessionIdOf, spawnOptions } from "./spawn.ts";
