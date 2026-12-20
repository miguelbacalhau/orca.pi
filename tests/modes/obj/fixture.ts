/**
 * Fixed runs, states, and agents for the orca panel tests. Not a test file:
 * vitest does not collect it; tsc and Biome check it like any `.ts`.
 */

import type { RecordingSummary } from "../../../src/core/subagents/api.ts";
import type { OrcaPanel } from "../../../src/modes/obj/mode.ts";
import type { ObjectiveView } from "../../../src/workflows/orca/api.ts";

export const NOW = Date.parse("2026-09-01T10:03:12.000Z");

export const agent = (
  over: Partial<RecordingSummary> = {},
): RecordingSummary => ({
  id: "20260901-100000-implement-abc123",
  file: `${OBJECTIVE_AGENTS}/${over.id ?? "20260901-100000-implement-abc123"}.jsonl`,
  name: "implement",
  description: "Orca implement stage",
  harness: "pi",
  model: "fake/coder",
  cwd: "/r/w1",
  status: "running",
  startedAt: "2026-09-01T10:00:00.000Z",
  workflow: { runId: "wf-1", phase: "Implementation" },
  ...over,
});

/** The running implementer and the planner that finished before it. */
export const agents = (): RecordingSummary[] => [
  agent(),
  agent({
    id: "20260901-095000-plan-def456",
    name: "plan",
    model: "fake/model",
    status: "completed",
    startedAt: "2026-09-01T09:50:00.000Z",
    endedAt: "2026-09-01T09:50:45.000Z",
    workflow: { runId: "wf-1", phase: "Planning" },
  }),
];

export const OBJECTIVE_KEY = "20261106-120000-two-files";
/** The log root every recording of the repository is under. */
const OBJECTIVE_AGENTS = "/r/.bare/orca/logs";

/** One phase in each row form: done, active (loop), pending, blocked. */
export const objectiveView = (
  over: Partial<ObjectiveView> = {},
): ObjectiveView => ({
  key: OBJECTIVE_KEY,
  slug: "two-files",
  title: "Two files",
  state: "active",
  branch: "feature/two-files",
  base: "main (aaaaaaa)",
  worktree: "/r/orca-two-files",
  deliverable: "verified",
  planned: true,
  phases: [
    {
      id: "P1",
      title: "Create a",
      state: "done",
      dependencies: [],
      mark: "✓ done bbbbbbb",
      worktree: "/r/orca-two-files",
    },
    {
      id: "P2",
      title: "Create b",
      state: "active",
      dependencies: ["P1"],
      mark: "● implement · review r2 · loop",
      worktree: "/r/orca-two-files-P2",
    },
    {
      id: "P3",
      title: "Create c",
      state: "pending",
      dependencies: [],
      mark: "◌ pending",
      worktree: "/r/orca-two-files",
    },
    {
      id: "P4",
      title: "Create d",
      state: "blocked",
      dependencies: [],
      mark: "✕ blocked on D7",
      worktree: "/r/orca-two-files",
    },
  ],
  open: [{ id: "D7", question: "Which format?" }],
  spikes: [],
  executor: {
    kind: "loop",
    label: "loop",
    running: true,
    agents: ["20260901-100000-implement-abc123"],
  },
  sessions: ["20260901-100000-implement-abc123"],
  ...over,
});

/** The executor's implementer. */
export const objectiveAgents = (): RecordingSummary[] => [agent()];

export const objectivePanel = (
  over: Partial<ObjectiveView> = {},
): OrcaPanel => ({
  objective: {
    view: objectiveView(over),
    agents: objectiveAgents(),
    spent: objectiveAgents(),
  },
});

/** Two objectives in two states, one archived, and a legacy run. */
export const objectiveList = (): OrcaPanel => ({
  objectives: {
    groups: [
      {
        state: "active",
        objectives: [
          {
            key: OBJECTIVE_KEY,
            title: "Two files",
            branch: "feature/two-files",
            progress: "1/4 phases done",
            loaded: false,
          },
        ],
      },
      {
        state: "discussing",
        objectives: [
          {
            key: "20261106-130000-retry",
            title: "Retry",
            branch: "feature/retry",
            progress: "no plan",
            loaded: false,
          },
        ],
      },
    ],
    archived: 2,
  },
});

export const panel = (
  over: { agents?: RecordingSummary[]; worktree?: string } = {},
): OrcaPanel => {
  const listed = over.agents ?? agents();
  return {
    objective: {
      view: objectiveView(over.worktree ? { worktree: over.worktree } : {}),
      agents: listed,
      spent: listed,
    },
  };
};
