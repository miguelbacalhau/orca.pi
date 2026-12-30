/**
 * Fixed runs, states, and agents for the orca panel tests. Not a test file:
 * vitest does not collect it; tsc and Biome check it like any `.ts`.
 */

import type { RecordingSummary } from "../../../src/core/subagents/api.ts";
import type { ObjectivePanel, OrcaPanel } from "../../../src/modes/obj/mode.ts";
import type {
  ObjectiveRow,
  ObjectiveView,
} from "../../../src/workflows/orca/api.ts";
import { standingOf } from "../../../src/workflows/orca/status.ts";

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
  overlaps: [],
  deliverable: "verified",
  unverified: [],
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
      mark: "● implement · code-review round 2 · loop",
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
  standing: standingOf({
    build: { phase: "P2", total: 4, stage: "code-review", round: 2 },
    here: true,
  }),
  beside: [],
  loaded: true,
  hosted: false,
  discussed: [],
  ownedSince: "2026-09-01T09:00:00.000Z",
  sessions: ["20260901-100000-implement-abc123"],
  ...over,
});

/** The executor's implementer. */
export const objectiveAgents = (): RecordingSummary[] => [agent()];

/** What is read of the one a cursor is on. */
export const objectiveStatus = (
  over: Partial<ObjectiveView> = {},
): ObjectivePanel => ({
  view: objectiveView(over),
  agents: objectiveAgents(),
  spent: objectiveAgents(),
});
export const objectivePanel = (
  over: Partial<ObjectiveView> = {},
): OrcaPanel => ({ objective: objectiveStatus(over) });

export const RETRY_KEY = "20261106-130000-retry";
const up = { state: { name: "ready" }, over: false, up: true } as const;
export const row = (over: Partial<ObjectiveRow> = {}): ObjectiveRow => ({
  key: OBJECTIVE_KEY,
  title: "Two files",
  state: "active",
  progress: "1/4",
  standing: standingOf({
    session: { ...up, busy: false },
    build: { phase: "P2", total: 4, stage: "implement" },
  }),
  current: false,
  loaded: false,
  hosted: true,
  ...over,
});
/** One that asks, one that builds and one that does not run; two archived. */
export const objectiveList = (
  objectives: ObjectiveRow[] = [
    row({
      key: RETRY_KEY,
      title: "Retry",
      state: "discussing",
      progress: undefined,
      standing: standingOf({
        session: { ...up, busy: true },
        question: "Which format?",
      }),
    }),
    row(),
    row({
      key: "20261106-140000-idle",
      title: "Idle",
      state: "ready",
      progress: "0/2",
      standing: standingOf({}),
      hosted: false,
    }),
  ],
): OrcaPanel => ({ objectives: { objectives, archived: 2, unreadable: 0 } });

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
