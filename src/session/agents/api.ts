/**
 * The session's side of subagents: what a spawn from this session inherits
 * (`spawnOptions`), the session's id as spawns record it, the log root every
 * recording of the repository goes to (`logs`, `logRoot`, `refreshLogRoot`),
 * where its live agents are read from, the agents voice in the chat and
 * their failures among the notifications, and
 * the configured harness, model and thinking level of a row (`defaults.ts`),
 * and what a tool that runs one agent for the session's model shares
 * (`call.ts`).
 */
export {
  type AgentCall,
  agentCalls,
  type CallDeps,
  CallEnded,
  callDeps,
  endCallsWithSession,
} from "./call.ts";
export {
  type AgentRow,
  agentRow,
  answerRow,
  type Ending,
  spokenReason,
  titleParameter,
} from "./call-row.ts";
export {
  type Cell,
  type CellChoices,
  canonicalModel,
  DEFAULT_ROW,
  defaultChoice,
  defaultKeys,
  defaultRow,
  HARNESS_DEFAULT,
  harnessChoices,
  harnessModels,
  harnessThinking,
  INHERIT,
  isThinking,
  modelChoices,
  ownModel,
  type ResolvedRow,
  type RowChoice,
  type RowKeys,
  resolveRow,
  rowKeys,
  SESSION,
  SETTINGS_FILE,
  settingsDirectory,
  spawnChoice,
  type Thinking,
  thinkingChoices,
  thinkingLevels,
} from "./defaults.ts";
export {
  ensureLogRoot,
  logRoot,
  logs,
  refreshLogRoot,
  repositoryKey,
  type SessionLogs,
} from "./logs.ts";
export {
  AGENTS,
  AGENTS_COLOR,
  AGENTS_NOTICE,
  elapsed,
  TRANSCRIPT_HINT,
} from "./notice.ts";
export { HeldResults, type Result } from "./results.ts";
export { type AgentsSource, liveSource } from "./source.ts";
export { sessionIdOf, spawnOptions } from "./spawn.ts";
