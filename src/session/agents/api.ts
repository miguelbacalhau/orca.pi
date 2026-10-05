/**
 * The session's side of subagents: what a spawn from this session inherits
 * (`spawnOptions`), the session's id as spawns record it, where its live
 * agents are read from, and the agents voice in the chat.
 */
export { AGENTS, elapsed, TRANSCRIPT_HINT } from "./notice.ts";
export { type AgentsSource, liveSource } from "./source.ts";
export { sessionIdOf, spawnOptions } from "./spawn.ts";
