/**
 * Agents for the session's model: the tools' names and how their rows and
 * answers draw, for whoever shows this session's chat elsewhere, which of
 * them run beside the conversation now (`spawnedAgents`) or have an answer
 * that it was not told yet too (`spawnedWork`), and how a
 * harness, a model and a thinking level that a call names are judged
 * (`chosen`), named (`likeliest`) and said (`runsOn`), for any other tool that
 * takes them.
 */
export { spawnedAgents, spawnedWork } from "./background.ts";
export { type Asked, chosen, likeliest, runsOn } from "./choice.ts";
export {
  registerSpawnedAnswer,
  SPAWN_AGENT,
  SPAWNED_AGENTS,
  spawnedPresentation,
  spawnPresentation,
} from "./render.ts";
