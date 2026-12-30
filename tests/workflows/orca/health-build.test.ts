import * as fs from "node:fs";
import * as path from "node:path";
import type { Static, TSchema } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checksFile } from "../../../src/workflows/orca/checks.ts";
import {
  healthDir,
  readSignals,
} from "../../../src/workflows/orca/health-store.ts";
import { LoopExecutor } from "../../../src/workflows/orca/loop.ts";
import { ObjectiveOwner } from "../../../src/workflows/orca/objective-owner.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  installPlan,
  loadPlan,
  objectiveDir,
  saveDecision,
  saveProposal,
  updateObjective,
} from "../../../src/workflows/orca/objective-store.ts";
import { exec } from "../../core/worktree/fixture.ts";
import {
  contextOf,
  fixture,
  judged,
  judges,
  type StageScript,
  type StageScriptRequest,
  scriptRunner,
} from "./fixture.ts";
import { draft, phase } from "./objective-fixture.ts";

// A build asks git hundreds of times: not through the gate, here.
vi.mock("../../../src/core/execution/api.ts", async (importOriginal) => {
  const { gitUngated } = await import("../../core/execution/ungated.ts");
  return gitUngated(await importOriginal());
});
vi.mock("../../../src/core/subagents/api.ts", async (importOriginal) => {
  const { withTestHarnesses } = await import(
    "../../core/subagents/fixtures/harnesses.ts"
  );
  return withTestHarnesses(await importOriginal());
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

type Hook = (request: StageScriptRequest, round: number) => unknown;

/**
 * One phase built by scripted agents, which `hook` may answer for: what the
 * build files about its own health, and what its agents note in passing.
 */
async function build(hook: Hook = () => undefined) {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const { key, worktree } = await createObjectiveWorktree(exec, f.repo, {
    idea: "One file",
    base: "main",
    cwd: f.bare.main,
  });
  updateObjective(f.repo, key, {
    outcome: "Deliver two independent files",
    requirements: [
      { id: "R1", text: "Deliver a.txt" },
      { id: "R2", text: "Deliver b.txt" },
    ],
    constraints: [{ id: "C1", text: "Write nothing outside a.txt and b.txt" }],
  });
  saveDecision(f.repo, key, {
    question: "Which line ending?",
    state: "decided",
    source: "discussion",
    options: ["LF", "CRLF"],
    decision: "LF",
  });
  installPlan(
    f.repo,
    key,
    saveProposal(f.repo, key, draft([phase(1), phase(2)])).number,
  );
  fs.mkdirSync(path.dirname(checksFile(f.repo.root)), { recursive: true });
  fs.writeFileSync(
    checksFile(f.repo.root),
    JSON.stringify({
      provenance: { derivedAt: "2026-11-06T12:00:00.000Z", sources: {} },
      checks: [{ id: "lint", run: "test -d .", timeout: 60, gate: "phase" }],
    }),
  );
  const requests: StageScriptRequest[] = [];
  const rounds = new Map<string, number>();
  const agent: StageScript = async <T extends TSchema>(
    request: StageScriptRequest<T>,
  ) => {
    requests.push(request);
    const round = rounds.get(request.stage) ?? 0;
    rounds.set(request.stage, round + 1);
    const override = await hook(request, round);
    if (override !== undefined) return override as Static<T>;
    const change = {
      message: "feat: create a",
      summary: "Wrote it",
      declines: [],
      status: "done",
      questions: [],
      readings: [],
    };
    switch (request.stage) {
      case "implement":
      case "repair":
        fs.writeFileSync(
          path.join(request.options.cwd as string, "a.txt"),
          "P1\n",
        );
        return change as Static<T>;
      case "code-review":
        return { findings: [] } as Static<T>;
      case "verify":
        return {
          coverage: ["R1", "C1"].map((briefId) => ({
            ...{ briefId, met: true, evidence: "a.txt", by: "reading" },
          })),
          differences: [],
          conflicts: [],
          history: [],
          blockers: [],
        } as Static<T>;
      default:
        throw new Error(`Unexpected stage ${request.stage}`);
    }
  };
  const executor = new LoopExecutor(f.pi, {
    decisions: judged(judges()),
    agent: scriptRunner(agent),
    preflight: async () => {},
  });
  let open = true;
  const owner = new ObjectiveOwner(
    (loaded) => open && loaded === key,
    () => [],
    () => ({ name: undefined, cwd: f.bare.main }),
  );
  owner.claim(f.repo, key);
  cleanups.unshift(() => {
    open = false;
    owner.settle();
  });
  // The first phase alone: what is looked at here is no matter of how many.
  const loop = await executor.start(f.ctx, f.repo, key, { until: "P1" });
  const outcome = await loop.done;
  return {
    ...f,
    key,
    worktree,
    outcome,
    requests,
    state: () => loadPlan(f.repo, key)?.phases[0].state,
    signals: () => readSignals(healthDir(f.repo.storage)),
  };
}

const schemaOf = (request: StageScriptRequest | undefined) => {
  const schema = request?.schema as
    | { properties?: Record<string, unknown> }
    | undefined;
  return Object.keys(schema?.properties ?? {});
};

describe("health in a build", () => {
  it("files what the implementer and the reviewer noted in their replies, once the turn has ended, and keeps it out of every record", async () => {
    const change = {
      message: "feat: create a",
      summary: "Wrote it",
      declines: [],
      status: "done",
      questions: [],
      readings: [],
    };
    const s = await build((request) => {
      if (request.stage === "implement") {
        fs.writeFileSync(
          path.join(request.options.cwd as string, "a.txt"),
          "P1\n",
        );
        return {
          ...change,
          health: [
            {
              what: "The setup script printed a stack trace",
              where: "bun install",
            },
          ],
        };
      }
      if (request.stage === "code-review" && contextOf(request)?.item)
        return {
          findings: [],
          health: [
            { what: "The diff was handed over twice", guess: "a retry" },
          ],
        };
      return undefined;
    });
    expect(s.state()).toBe("done");
    expect(s.signals()).toMatchObject([
      {
        from: { kind: "agent", stage: "implement" },
        objective: s.key,
        phase: "P1",
        what: "The setup script printed a stack trace",
        where: "bun install",
      },
      {
        from: { kind: "agent", stage: "code-review" },
        objective: s.key,
        phase: "P1",
        what: "The diff was handed over twice",
        guess: "a retry",
      },
    ]);
    // The schema each was handed offers the list.
    const of = (stage: string) => s.requests.find((r) => r.stage === stage);
    expect(schemaOf(of("implement"))).toContain("health");
    expect(schemaOf(of("code-review"))).toContain("health");
    // Nothing the build recorded knows of the list: a step's identity and
    // its output are what they were without it.
    const records = objectiveDir(s.repo, s.key);
    const written = fs
      .readdirSync(records, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"),
      )
      .join("\n");
    expect(written).not.toContain("stack trace");
    expect(written).not.toContain('"health"');
  });

  it("signals an agent that failed with its provider in reach, once however often, and not again as the retry it leads to", async () => {
    const s = await build((request, round) => {
      if (request.stage === "implement" && round < 1)
        throw new Error("implement agent failed: schema mismatch");
      return undefined;
    });
    expect(s.state()).toBe("done");
    const signals = s.signals();
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      from: { kind: "orca" },
      objective: s.key,
      phase: "P1",
      key: `agent-failed:${s.key}:P1/implement`,
      count: 1,
    });
    expect(signals[0].what).toMatch(
      /^The agent of step P1\/implement failed, and its provider was not out: implement agent failed: schema mismatch/,
    );
  });

  it("signals a review asked for the very tree the last one read", async () => {
    const finding = {
      id: "F1",
      severity: "high",
      location: "a.txt:1",
      rationale: "Wrong content",
      disposition: "open",
      evidence: "a.txt holds the wrong line",
      fixLocation: "local-code",
    };
    const s = await build((request, round) =>
      request.stage === "code-review" && round === 0
        ? { findings: [finding] }
        : undefined,
    );
    // The repair wrote what was there; the second review passed it.
    expect(s.state()).toBe("done");
    expect(s.signals()).toMatchObject([
      {
        from: { kind: "orca" },
        phase: "P1",
        key: `same-tree-review:${s.key}:P1`,
      },
    ]);
    expect(s.signals()[0].what).toMatch(
      /^Round 1 of P1 asks for a review of the tree the round before reviewed/,
    );
  });

  it("files nothing for a build that went as meant", async () => {
    const s = await build();
    expect(s.state()).toBe("done");
    expect(s.signals()).toEqual([]);
  });

  it("files nothing for a review of the same tree under a commit message put right", async () => {
    const s = await build((request, round) => {
      if (request.stage === "code-review" && round === 0)
        return {
          findings: [
            {
              id: "M1",
              severity: "high",
              location: "commit message",
              rationale: "AGENTS.md asks for a Refs footer",
              disposition: "open",
              evidence: "AGENTS.md, Commits",
              fixLocation: "local-code",
            },
          ],
        };
      return request.stage === "repair"
        ? {
            message: "feat: create a\n\nRefs: #7",
            summary: "Added the footer",
            declines: [],
            status: "done",
            questions: [],
            readings: [],
          }
        : undefined;
    });
    expect(s.state()).toBe("done");
    expect(s.requests.map((r) => r.stage)).toContain("repair");
    expect(s.signals()).toEqual([]);
  });
});
