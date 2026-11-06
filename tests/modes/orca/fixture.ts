/**
 * Fixed runs, states, and agents for the orca panel tests. Not a test file:
 * vitest does not collect it; tsc and Biome check it like any `.ts`.
 */

import type { AgentMetadata } from "../../../src/core/subagents/api.ts";
import type {
  OrcaPanel,
  RunPanel,
  RunState,
} from "../../../src/modes/orca/mode.ts";
import type {
  Manifest,
  ObjectiveView,
} from "../../../src/workflows/orca/api.ts";

export const RUN_ID = "two-files-0123456789ab";
const AGENTS_DIR = `/r/.orca/pi/runs/${RUN_ID}/agents`;
const models = {
  research: { model: "fake/model", thinking: "off" as const },
  spec: { model: "fake/model", thinking: "off" as const },
  plan: { model: "fake/model", thinking: "off" as const },
  reconcile: { model: "fake/model", thinking: "off" as const },
  implement: { model: "fake/coder", thinking: "high" as const },
  review: { model: "fake/model", thinking: "off" as const },
  repair: { model: "fake/coder", thinking: "high" as const },
  verify: { model: "fake/model", thinking: "off" as const },
};

export const manifest: Manifest = {
  version: 1,
  promptVersion: 1,
  id: RUN_ID,
  repository: "/r/.bare",
  root: "/r",
  directory: `/r/.orca/pi/runs/${RUN_ID}`,
  createdAt: "2026-09-01T00:00:00.000Z",
  brief: {
    version: 1,
    id: "brief-1",
    revision: 1,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    content: {
      title: "Two files",
      outcome: "Deliver two independent files",
      requirements: [{ id: "R1", text: "Deliver a.txt" }],
      nonGoals: [],
      direction: [],
      inputs: [],
      outputs: [],
      constraints: [],
      doubtRule: "prefer-smaller-scope",
      checkpoint: "straight-through",
    },
  },
  briefDigest: "brief-digest",
  options: {
    baseRef: "main",
    slug: "two-files",
    models,
    concurrency: 2,
    repairRounds: 2,
    agentAttempts: 2,
    publicationAttempts: 3,
    checks: [
      { id: "project", command: "git", args: ["diff", "--check"], timeout: 1 },
    ],
    finalChecks: [],
    setup: [],
    cleanup: [],
    environmentPolicy: "none",
  },
  baseCommit: "0b1a40e0b1a40e0b1a40e0b1a40e0b1a40e0b1a40e",
  targetRef: "refs/heads/feature/two-files",
  launchDigest: "launch-digest",
};

export const item = (
  over: Partial<RunState["items"][number]> = {},
): RunState["items"][number] => ({
  id: "W1",
  title: "Write the first file",
  stage: "implement",
  dependencies: [],
  findings: 0,
  blocker: "",
  worktree: "/r/orca-two-files-W1",
  branch: "feature/two-files-W1",
  ...over,
});

export const event = (
  type: string,
  data: unknown,
  at = "2026-09-01T10:20:30.000Z",
): RunState["recent"][number] => ({ version: 1, at, type, data });

/** A running run in Implementation with two items, W2 waiting on W1. */
export const state = (over: Partial<RunState> = {}): RunState => ({
  id: RUN_ID,
  branch: manifest.targetRef,
  directory: manifest.directory,
  phase: "Implementation",
  items: [
    item(),
    item({
      id: "W2",
      title: "Write the second file",
      stage: "pending",
      dependencies: ["W1"],
      worktree: "",
      branch: "",
    }),
  ],
  agents: AGENTS_DIR,
  resolutions: [],
  status: "running-recently-observed",
  owned: true,
  owner: { token: "owner-token" },
  lock: { verdict: "held", reason: "held by pid 1 on host" },
  cancellation: "none",
  latest: [],
  recent: [
    event("phase", { phase: "Implementation" }, "2026-09-01T10:00:00.000Z"),
    event("stage", { key: "W1/implement", stage: "implement", cwd: "/r/w1" }),
  ],
  pendingCancellation: [],
  outcome: undefined,
  ...over,
});

/** Started at 10:00 UTC; the tests' clock is 10:03:12. */
export const NOW = Date.parse("2026-09-01T10:03:12.000Z");

export const agent = (over: Partial<AgentMetadata> = {}): AgentMetadata => ({
  id: "20260901-100000-implement-abc123",
  name: "implement",
  description: "Orca implement stage",
  pid: 42,
  model: "fake/coder",
  cwd: "/r/w1",
  status: "running",
  startedAt: "2026-09-01T10:00:00.000Z",
  workflow: { runId: "wf-1", phase: "Implementation" },
  ...over,
});

/** The running implementer and the planner that finished before it. */
export const agents = (): AgentMetadata[] => [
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

export const runPanel = (over: Partial<RunPanel> = {}): RunPanel => ({
  manifest,
  state: state(),
  worktree: "/r/orca-two-files",
  agents: agents(),
  ...over,
});

export const panel = (over: Partial<RunPanel> = {}): OrcaPanel => ({
  run: runPanel(over),
  runs: [],
});

export const runList = (): OrcaPanel => ({
  runs: [
    {
      value: RUN_ID,
      label: "Two files",
      description: "running-recently-observed · Implementation",
    },
    {
      value: "other-run-0000000000ab",
      label: "Other run",
      description: "complete · Verification",
    },
  ],
});

export const OBJECTIVE_KEY = "20261106-120000-two-files";
const OBJECTIVE_AGENTS = `/r/.orca/pi/objectives/${OBJECTIVE_KEY}/loop/P2/1/agents`;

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
      mark: "● implement · review r2 · run R1",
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
  runs: [{ run: "R1", id: `${OBJECTIVE_KEY}-R1`, status: "⠋ running" }],
  executor: {
    kind: "run",
    label: "run R1",
    running: true,
    agents: OBJECTIVE_AGENTS,
  },
  spend: [OBJECTIVE_AGENTS],
  ...over,
});

/** The executor's implementer, its transcript file named. */
export const objectiveAgents = (): AgentMetadata[] => [
  agent({
    outputFile: `${OBJECTIVE_AGENTS}/20260901-100000-implement-abc123.txt`,
  }),
];

export const objectivePanel = (
  over: Partial<ObjectiveView> = {},
): OrcaPanel => ({
  objective: {
    view: objectiveView(over),
    agents: objectiveAgents(),
    spent: objectiveAgents(),
  },
  runs: [],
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
  runs: [
    { value: RUN_ID, label: "Two files run", description: "✓ done · verify" },
  ],
});
