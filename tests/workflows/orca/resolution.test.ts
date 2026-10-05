import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentExecutionScope } from "../../../src/core/execution/api.ts";
import type { StepRunner } from "../../../src/core/workflow/api.ts";
import {
  OrcaController,
  type Report,
} from "../../../src/workflows/orca/controller.ts";
import { investigateResolution } from "../../../src/workflows/orca/investigation.ts";
import {
  pendingResolutions,
  ResolutionPending,
  resolveBlocker,
  saveResolution,
} from "../../../src/workflows/orca/resolution.ts";
import type { Runtime } from "../../../src/workflows/orca/runtime.ts";
import {
  digest,
  event,
  events,
  requestCancellation,
  view,
  writeJson,
} from "../../../src/workflows/orca/store.ts";
import { git } from "../../core/worktree/fixture.ts";
import {
  breakdown,
  content,
  contextOf,
  deliveries,
  fakeAgent,
  fixture,
  spec,
} from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const rejected = {
  coverage: content.requirements.map((r) => ({
    briefId: r.id,
    preserved: r.id !== "R1",
    evidence: "Discovery does not cover custom storage directories",
  })),
  blockers: ["Specify durable discovery for every spawned agent"],
};
const input = "Record all spawn roots durably and test discovery after reload.";
/** A contract that fails deterministic validation: it drops a requirement. */
function invalid() {
  const contract = spec();
  contract.items.pop();
  contract.requirements.pop();
  return contract;
}

function correction(
  f: Awaited<ReturnType<typeof fixture>>,
  resolution = input,
) {
  const request = pendingResolutions(f.manifest)[0];
  if (!request) throw new Error("No pending resolution");
  return {
    requestId: request.id,
    requestDigest: request.requestDigest,
    resolution,
  };
}

describe("human resolution of feature contract blockers", () => {
  // The phase only changes the request's wording, so one phase covers both.
  it("persists a blocker without opening UI, then consumes the conversational correction", async () => {
    const phase = "Specification" as const;
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    f.ctx.ui.input = vi.fn();
    f.ctx.ui.custom = vi.fn();
    const step: StepRunner = async (_definition, value, run) =>
      run({} as never, value);
    const runtime = {
      manifest: f.manifest,
      wf: { ctx: f.ctx, step, signal: new AbortController().signal },
    } as unknown as Runtime;
    const request = {
      id: "retry-0",
      phase,
      reason: "R1: Missing durable discovery",
      context: { spec: spec() },
    };
    await expect(resolveBlocker(runtime, request)).rejects.toBeInstanceOf(
      ResolutionPending,
    );
    const [pending] = pendingResolutions(f.manifest);
    expect(pending.context).toEqual(request.context);
    expect(pending.requestDigest).toBe(digest({ version: 1, ...request }));
    expect(view(f.manifest).resolutions).toHaveLength(1);
    const answer = {
      requestId: pending.id,
      requestDigest: pending.requestDigest,
      resolution: input,
    };
    expect(() =>
      saveResolution(f.manifest, { ...answer, requestDigest: "stale" }),
    ).toThrow("stale");
    expect(() =>
      saveResolution(f.manifest, { ...answer, resolution: " " }),
    ).toThrow("required");
    saveResolution(f.manifest, answer);
    saveResolution(f.manifest, answer);
    expect(() =>
      saveResolution(f.manifest, { ...answer, resolution: "different" }),
    ).toThrow("different correction");
    await expect(resolveBlocker(runtime, request)).resolves.toBe(input);
    expect(view(f.manifest).resolutions).toEqual([]);
    expect(() => saveResolution(f.manifest, answer)).toThrow(
      "no longer pending",
    );
    expect(f.ctx.ui.input).not.toHaveBeenCalled();
    expect(f.ctx.ui.custom).not.toHaveBeenCalled();
    expect(
      fs.readFileSync(
        path.join(f.manifest.directory, "resolutions/retry-0.md"),
        "utf8",
      ),
    ).toContain(content.requirements[0].text);
    await expect(
      resolveBlocker(runtime, { ...request, reason: "Changed" }),
    ).rejects.toThrow("Resolution request changed");
  });

  it("reuses an answer saved before its checkpoint could acknowledge completion", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const direct: StepRunner = async (_definition, value, run) =>
      run({} as never, value);
    const runtime = {
      manifest: f.manifest,
      wf: { ctx: f.ctx, step: direct, signal: new AbortController().signal },
    } as unknown as Runtime;
    const request = {
      id: "spec-0",
      phase: "Specification" as const,
      reason: "Missing discovery",
      context: rejected,
    };
    await expect(resolveBlocker(runtime, request)).rejects.toBeInstanceOf(
      ResolutionPending,
    );
    saveResolution(f.manifest, correction(f));
    runtime.wf.step = async (_definition, value, run) => {
      await run({} as never, value);
      throw new Error("Lost checkpoint acknowledgment");
    };
    await expect(resolveBlocker(runtime, request)).rejects.toThrow(
      "Lost checkpoint acknowledgment",
    );
    expect(
      events(f.manifest.directory).some(
        (e) => e.type === "resolution-provided",
      ),
    ).toBe(false);
    runtime.wf.step = async (definition, value) => {
      if (definition.recovery?.kind !== "reconcile")
        throw new Error("Expected reconciliation");
      const decision = await definition.recovery.reconcile({} as never, value, {
        id: definition.id,
        version: definition.version,
        input: value,
        attempt: 1,
        status: "started",
      });
      if (decision.action !== "completed")
        throw new Error("Answer was not recovered");
      return decision.value;
    };
    await expect(resolveBlocker(runtime, request)).resolves.toBe(input);
    expect(view(f.manifest).resolutions).toEqual([]);
  });

  it("resumes a legacy spec-blocked report without discarding its checkpoints", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let reviewed = 0;
    let generated = 0;
    let regenerated: () => void = () => {};
    const revising = new Promise<void>((resolve) => {
      regenerated = resolve;
    });
    const controller = new OrcaController(f.pi, {
      preflight: async () => {},
      agent: fakeAgent(spec(), async (request) => {
        const context = contextOf(request);
        if (request.stage === "spec" && ++generated === 2) return invalid();
        if (request.stage === "spec" && generated === 3) {
          // The resolution's revision is all this needs; stop there.
          regenerated();
          await new Promise<void>((_resolve, reject) =>
            currentExecutionScope()?.signal.addEventListener(
              "abort",
              () => reject(new Error("cancelled")),
              { once: true },
            ),
          );
        }
        if (request.stage === "reconcile" && !context.plans && ++reviewed === 1)
          return rejected;
      }),
    });
    const paused = controller.start(f.ctx, f.repo, f.manifest);
    await paused.done;
    const old: Report = {
      version: 1,
      runId: f.manifest.id,
      status: "blocked",
      commit: f.manifest.baseCommit,
      branch: f.manifest.targetRef,
      branchVerified: false,
      coverage: [],
      items: [],
      blockers: rejected.blockers,
      retained: [],
      evidence: f.manifest.directory,
      findings: [],
      deviations: [],
      cleanupErrors: [],
      usage: "unavailable",
    };
    writeJson(path.join(f.manifest.directory, "report.json"), old);
    event(f.manifest.directory, "report-ready", { digest: digest(old) });
    event(f.manifest.directory, "terminal", {
      status: "blocked",
      commit: old.commit,
      report: path.join(f.manifest.directory, "report.md"),
    });
    expect(view(f.manifest).status).toBe("finished");
    const reopened = controller.start(f.ctx, f.repo, f.manifest);
    await reopened.done;
    expect(view(f.manifest).status).toBe("awaiting-resolution");
    expect(generated).toBe(2);
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(
            f.manifest.directory,
            "reports",
            `blocked-${digest(old)}.json`,
          ),
          "utf8",
        ),
      ),
    ).toEqual(old);
    // Resolving revises once from the retained checkpoints, never from scratch.
    const resumed = controller.start(f.ctx, f.repo, f.manifest, {
      resolution: correction(f),
    });
    await revising;
    requestCancellation(f.manifest);
    await resumed.done;
    expect(generated).toBe(3);
    expect(reviewed).toBe(1);
  }, 30000);
  it("refuses to reopen a spec-blocked run whose rejected draft predates cited constraints and direction", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let generated = 0;
    const controller = new OrcaController(f.pi, {
      preflight: async () => {},
      agent: fakeAgent(spec(), async (request) => {
        const context = contextOf(request);
        if (request.stage === "spec" && ++generated === 2) return invalid();
        if (request.stage === "reconcile" && !context.plans) return rejected;
      }),
    });
    const paused = controller.start(f.ctx, f.repo, f.manifest);
    await paused.done;
    // Rewrite the rejected draft as runs saved it before this format, and
    // close the run with a blocked report, as an older version did.
    const key = "spec/revision-1";
    const {
      constraints: _constraints,
      direction: _direction,
      ...legacy
    } = invalid();
    writeJson(
      path.join(f.manifest.directory, "verification", "spec-revision-1.json"),
      legacy,
    );
    event(f.manifest.directory, "stage-completed", {
      key,
      digest: digest(legacy),
    });
    const old: Report = {
      version: 1,
      runId: f.manifest.id,
      status: "blocked",
      commit: f.manifest.baseCommit,
      branch: f.manifest.targetRef,
      branchVerified: false,
      coverage: [],
      items: [],
      blockers: rejected.blockers,
      retained: [],
      evidence: f.manifest.directory,
      findings: [],
      deviations: [],
      cleanupErrors: [],
    };
    writeJson(path.join(f.manifest.directory, "report.json"), old);
    event(f.manifest.directory, "report-ready", { digest: digest(old) });
    event(f.manifest.directory, "terminal", {
      status: "blocked",
      commit: old.commit,
      report: path.join(f.manifest.directory, "report.md"),
    });
    const before = events(f.manifest.directory).length;
    expect(() => controller.start(f.ctx, f.repo, f.manifest)).toThrow(
      "predates specs that carry the brief's constraints and direction",
    );
    expect(generated).toBe(2);
    expect(
      events(f.manifest.directory)
        .slice(before)
        .some((e) => e.type === "resolution-reopened"),
    ).toBe(false);
    expect(fs.existsSync(path.join(f.manifest.directory, "reports"))).toBe(
      false,
    );
    expect(view(f.manifest).status).toBe("finished");
  }, 30000);
  it("revises a rejected spec once, pauses only when the final revision is invalid, and retains the answer across an interruption", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    f.ctx.ui.custom = vi.fn();
    const answers = vi.fn(async () => input);
    f.ctx.ui.input = answers;
    let generated = 0;
    let reviewed = 0;
    let cancelOnce = true;
    let interrupt: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      interrupt = resolve;
    });
    const controller = new OrcaController(f.pi, {
      preflight: async () => {},
      agent: fakeAgent(spec(), async (request) => {
        const context = contextOf(request);
        if (request.stage === "spec") {
          generated++;
          const feedback = context.feedback ? JSON.parse(context.feedback) : {};
          // Every revision after a review carries its findings.
          if (generated === 2 || generated === 5)
            expect(feedback.review).toContain(rejected.blockers[0]);
          if (generated > 2) expect(feedback.resolution).toBe(input);
          if (feedback.resolution && cancelOnce) {
            cancelOnce = false;
            interrupt();
            const scope = currentExecutionScope();
            await new Promise<void>((_resolve, reject) =>
              scope?.signal.addEventListener(
                "abort",
                () => reject(new Error("cancelled")),
                { once: true },
              ),
            );
          }
          // The automatic revision fails validation: only that asks the human.
          const corrected = generated === 2 ? invalid() : spec();
          corrected.items[0].title = `Correction ${generated}`;
          return corrected;
        }
        if (request.stage === "reconcile" && !context.plans) {
          reviewed++;
          if (reviewed > 1) expect(context.resolution).toBe(input);
          return rejected;
        }
        if (request.stage === "implement") expect(reviewed).toBe(2);
      }),
    });
    const draft = (correction: number) => {
      const current = fs.readFileSync(
        path.join(f.manifest.directory, "spec.md"),
        "utf8",
      );
      expect(current).toContain("Draft — pending validation and review");
      expect(current).toContain(`Correction ${correction}`);
    };
    // Review rejects, the automatic revision is invalid: pause and tell the
    // conversation, never ask in the UI.
    const paused = controller.start(f.ctx, f.repo, f.manifest);
    await paused.done;
    expect(view(f.manifest).status).toBe("awaiting-resolution");
    expect(view(f.manifest).cancellation).toBe("drained");
    expect(f.pi.appendEntry).toHaveBeenCalledWith("orca:notice", {
      level: "warning",
      text: expect.stringContaining("Omitted approved requirement R2"),
    });
    expect(
      events(f.manifest.directory).some((e) => e.type === "terminal"),
    ).toBe(false);
    expect(fs.existsSync(path.join(f.manifest.directory, "owner"))).toBe(false);
    draft(2);
    // The answered revision is interrupted; resuming reuses the saved answer.
    const second = controller.start(f.ctx, f.repo, f.manifest, {
      resolution: correction(f),
    });
    await entered;
    second.cancel();
    await second.done;
    expect(view(f.manifest).resolutions).toEqual([]);
    // The human-authorized revision is reviewed again; its rejection gets one
    // automatic revision, which is final and launches without re-review.
    const run = controller.start(f.ctx, f.repo, f.manifest);
    const result = await run.handle.wait();
    await run.done;
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    // original, invalid revision, interrupted, resumed, final revision
    expect(generated).toBe(5);
    expect(reviewed).toBe(2);
    expect(answers).not.toHaveBeenCalled();
    expect(f.ctx.ui.custom).not.toHaveBeenCalled();
    const current = fs.readFileSync(
      path.join(f.manifest.directory, "spec.md"),
      "utf8",
    );
    expect(current).toContain("Correction 5");
    expect(current).not.toContain("Correction 4");
    expect(current).not.toContain("Draft — pending validation and review");
    expect(view(f.manifest).resolutions).toEqual([]);
    const history = events(f.manifest.directory);
    expect(
      history.filter((e) => e.type === "resolution-required"),
    ).toHaveLength(1);
    expect(
      history.filter((e) => e.type === "resolution-provided"),
    ).toHaveLength(1);
    expect(history.filter((e) => e.type === "spec-revise")).toHaveLength(2);
    expect(
      history.findLast((e) => e.type === "spec-intent")?.data,
    ).toMatchObject({ revision: 3 });
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(f.manifest.directory, "resolutions/spec-1.response.json"),
          "utf8",
        ),
      ).resolution,
    ).toBe(input);
  }, 45000);

  it("retains failed plan outcomes while paused instead of consuming more attempts on resume", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let calls = 0;
    const controller = new OrcaController(f.pi, {
      preflight: async () => {},
      agent: fakeAgent(spec(), async (request) => {
        const context = contextOf(request);
        if (request.stage === "plan" && !context.plans) {
          calls++;
          if (!context.feedback?.resolution)
            throw new Error("Planning service failed");
        }
      }),
    });
    const paused = controller.start(f.ctx, f.repo, f.manifest);
    await paused.done;
    expect(view(f.manifest).status).toBe("awaiting-resolution");
    expect(calls).toBe(8); // two items, two revisions, two stage attempts
    const resumed = controller.start(f.ctx, f.repo, f.manifest, {
      resolution: correction(
        f,
        "Service restored; retry the plans against the same spec.",
      ),
    });
    const result = await resumed.handle.wait();
    await resumed.done;
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(calls).toBe(10); // only the human-authorized revision ran again
  }, 30000);

  it("replans once on plan conflicts, then builds carrying the objections instead of pausing", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    // Two independent items are one readiness wave, reconciled together.
    const contract = spec();
    const issue = "W2 assumes a different shape for the shared record";
    let reconciled = 0;
    const objections: Record<string, unknown> = {};
    const controller = new OrcaController(f.pi, {
      preflight: async () => {},
      agent: fakeAgent(contract, async (request) => {
        const context = contextOf(request);
        // Planners see their item's real dependencies.
        if (request.stage === "plan" && !context.plans)
          expect(context.item.dependencies).toEqual(
            contract.items.find((i) => i.id === context.item.id)?.dependencies,
          );
        if (request.stage === "reconcile" && context.plans) {
          reconciled++;
          return { clean: false, issues: [issue] };
        }
        if (request.stage === "implement")
          objections[context.item.id] = context.plan.objections;
      }),
    });
    const run = controller.start(f.ctx, f.repo, f.manifest);
    const result = await run.handle.wait();
    await run.done;
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(reconciled).toBe(2);
    expect(pendingResolutions(f.manifest)).toEqual([]);
    expect(objections).toEqual({ W1: undefined, W2: [issue] });
  }, 30000);

  it("escalates unresolved planning blockers after the automatic revision", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    f.ctx.ui.input = vi.fn(
      async () => "Clarify the existing interfaces without changing the spec.",
    );
    let planned = 0;
    const controller = new OrcaController(f.pi, {
      preflight: async () => {},
      agent: fakeAgent(spec(), async (request) => {
        const context = contextOf(request);
        if (request.stage === "plan" && !context.plans) {
          planned++;
          return {
            steps: ["Implement the owned file"],
            interfaces: [],
            checks: ["test -f"],
            blockers: context.feedback?.resolution
              ? []
              : ["Interface needs clarification"],
          };
        }
        if (request.stage === "implement") expect(planned).toBe(6);
      }),
    });
    const paused = controller.start(f.ctx, f.repo, f.manifest);
    await paused.done;
    const frozen = fs.readFileSync(
      path.join(f.manifest.directory, "spec.json"),
      "utf8",
    );
    expect(pendingResolutions(f.manifest)[0].reason).toContain(
      "W1: Interface needs clarification",
    );
    const run = controller.start(f.ctx, f.repo, f.manifest, {
      resolution: correction(
        f,
        "Clarify the existing interfaces without changing the spec.",
      ),
    });
    const result = await run.handle.wait();
    await run.done;
    expect(
      fs.readFileSync(path.join(f.manifest.directory, "spec.json"), "utf8"),
    ).toBe(frozen);
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(f.ctx.ui.input).not.toHaveBeenCalled();
    expect(
      events(f.manifest.directory).find((e) => e.type === "resolution-required")
        ?.data,
    ).toMatchObject({ phase: "Planning", id: "plans-W1-1" });
  }, 30000);

  it("pauses for a later wave's planning blocker once independent work is delivered, and investigates at that wave's tip", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const blocker = "W1's public metadata is absent from the working tree";
    const planned: string[] = [];
    const implemented: string[] = [];
    const controller = new OrcaController(f.pi, {
      preflight: async () => {},
      agent: fakeAgent(breakdown([[], ["W1"]]), async (request) => {
        const context = contextOf(request);
        if (request.stage === "plan") {
          planned.push(context.item.id);
          if (context.item.id === "W2" && !context.feedback?.resolution)
            return {
              steps: ["Write b.txt"],
              interfaces: [],
              checks: ["test -f b.txt"],
              blockers: [blocker],
            };
        }
        if (request.stage === "implement") implemented.push(context.item.id);
      }),
    });
    const paused = controller.start(f.ctx, f.repo, f.manifest);
    expect(await paused.handle.wait()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Waiting for your resolution"),
    });
    await paused.done;
    const tip = deliveries(f.manifest.directory).get("W1");
    expect(tip).toBeDefined();
    const [request] = pendingResolutions(f.manifest);
    expect(request).toMatchObject({
      id: "plans-W2-1",
      phase: "Planning",
      reason: `W2: ${blocker}`,
      context: { wave: ["W2"], tip },
    });
    const state = view(f.manifest);
    expect(state.status).toBe("awaiting-resolution");
    expect(state.items.map(({ id, stage }) => ({ id, stage }))).toEqual([
      { id: "W1", stage: "succeeded" },
      { id: "W2", stage: "needs input" },
    ]);
    expect(planned).toEqual(["W1", "W2", "W2"]);
    expect(implemented).toEqual(["W1"]);

    // The investigation reads the code the blocker was found in.
    const findings = {
      explanation: "W1 is delivered",
      evidence: ["a.txt"],
      solutions: [{ correction: "Plan on a.txt", tradeoffs: "None" }],
      recommendation: "Plan on a.txt",
      unknowns: [],
    };
    let checkout: { head: string; files: string[] } | undefined;
    const record = await investigateResolution(
      f.ctx,
      f.repo,
      f.manifest,
      {
        requestId: request.id,
        requestDigest: request.requestDigest,
        kind: "research",
        question: "Is W1 delivered where W2 is planned?",
      },
      async (agentRequest) => {
        const cwd = agentRequest.options.cwd as string;
        checkout = {
          head: git(cwd, "rev-parse", "HEAD"),
          files: ["a.txt", "b.txt"].filter((file) =>
            fs.existsSync(path.join(cwd, file)),
          ),
        };
        return findings as never;
      },
      new Set(),
    );
    expect(record).toMatchObject({ status: "completed", commit: tip });
    expect(checkout).toEqual({ head: tip, files: ["a.txt"] });

    const resumed = controller.start(f.ctx, f.repo, f.manifest, {
      resolution: correction(f, "W1 is delivered; plan W2 on top of it."),
    });
    const result = await resumed.handle.wait();
    await resumed.done;
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    // W1's plan and build replay; only W2's authorized revision is new.
    expect(planned).toEqual(["W1", "W2", "W2", "W2"]);
    expect(implemented).toEqual(["W1", "W2"]);
  }, 45000);
});
