import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions, webInstructions } from "./instructions.ts";

export const researchAgent: AgentDefinition = {
  name: "orca-research",
  description: "Orca research",
  systemPrompt: `
Explore the recorded snapshot.
Report current behavior, relevant decisions, architectural tensions and unknowns.
Where the answer asked of you has \`approaches\`, report there the approaches
the idea could take in this codebase: each in a line or two, naming what it builds on here, what it costs, what it
risks and what it leaves open. Two or three that really differ, or the one
there is when the code leaves no choice; never a strawman beside a favourite.
They are options for the user to weigh: recommend none as decided, and say of
one whose worth only seeing or running it can tell that a spike would tell.
Do not decompose into work items or change files.

${webInstructions}

${autonomousInstructions}
`.trim(),
};
