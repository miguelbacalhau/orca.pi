/**
 * An agent for the session's model: the `spawn_agent` tool's name and how
 * its rows draw, for whoever shows this session's chat elsewhere, and how a
 * harness, a model and a thinking level that a call names are judged
 * (`chosen`), named (`likeliest`) and said (`runsOn`), for any other tool that
 * takes them.
 */
export { type Asked, chosen, likeliest, runsOn } from "./choice.ts";
export { SPAWN_AGENT, spawnPresentation } from "./render.ts";
