Reusable subagent definitions, one per file. Each exports an `AgentDefinition`
for `core/subagents/api.ts`; definitions do not import workflows or register
anything with Pi. `instructions.ts` holds their shared autonomous-agent constraints.

Import a definition directly and supply the task, working directory, tool allowlist,
and optional output schema at the call site. For example, from another workflow:

```ts
import { reviewAgent } from "../../agents/review.ts";
import { spawnAgent } from "../../core/subagents/api.ts";

const review = spawnAgent(ctx, reviewAgent, {
  prompt: "Review this diff against the supplied requirements: …",
  cwd: snapshotPath,
  tools: ["read", "grep", "find", "ls"],
  noExtensions: true,
  storageRoot: transcriptDirectory,
});
const result = await review.wait();
```

The existing `feature-*` names are retained for transcript compatibility. Models,
thinking, tool restrictions, result schemas, and scheduling belong to the caller.
This directory is not a Pi discovery directory and requires no package configuration.
