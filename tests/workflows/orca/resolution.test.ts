import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentExecutionScope } from "../../../src/core/subagents/api.ts";
import type { StepRunner } from "../../../src/core/workflow/api.ts";
import {
  OrcaController,
  type Report,
} from "../../../src/workflows/orca/controller.ts";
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
import { content, fakeAgent, fixture, spec } from "./fixture.ts";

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
  it.each(["Specification", "Planning"] as const)(
    "persists the %s blocker without opening UI, then consumes the conversational correction",
    async (phase) => {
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
    },
  );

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
    const controller = new OrcaController(f.pi, {
      preflight: async () => {},
      agent: fakeAgent(spec(), async (request) => {
        const context = JSON.parse(request.prompt).context;
        if (request.stage === "spec") generated++;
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
    expect(generated).toBe(1);
    const resumed = controller.start(f.ctx, f.repo, f.manifest, {
      resolution: correction(f),
    });
    const result = await resumed.handle.wait();
    await resumed.done;
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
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
    expect(
      events(f.manifest.directory).filter((e) => e.type === "terminal"),
    ).toHaveLength(2);
    expect(requestCancellation(f.manifest)).toBe("Run already finished");
    expect(() => controller.start(f.ctx, f.repo, f.manifest)).toThrow(
      "Only specification-blocked",
    );
  }, 30000);
  it("escalates in straight-through mode and re-reviews each human-authorized revision", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let generated = 0;
    let reviewed = 0;
    f.ctx.ui.input = vi.fn();
    f.ctx.ui.custom = vi.fn();
    const controller = new OrcaController(f.pi, {
      preflight: async () => {},
      agent: fakeAgent(spec(), async (request) => {
        const context = JSON.parse(request.prompt).context;
        if (request.stage === "spec") {
          generated++;
          if (generated > 1)
            expect(JSON.parse(context.feedback).resolution).toBe(input);
          const corrected = spec();
          corrected.items[0].title = `Correction ${generated}`;
          return corrected;
        }
        if (request.stage === "reconcile" && !context.plans) {
          reviewed++;
          if (reviewed > 1) expect(context.resolution).toBe(input);
          if (reviewed <= 2) return rejected;
        }
        if (request.stage === "implement") expect(reviewed).toBe(3);
      }),
    });
    let run = controller.start(f.ctx, f.repo, f.manifest);
    for (let revision = 0; revision < 2; revision++) {
      await run.done;
      expect(generated).toBe(revision + 1);
      expect(fs.existsSync(path.join(f.manifest.directory, "owner"))).toBe(
        false,
      );
      const current = fs.readFileSync(
        path.join(f.manifest.directory, "spec.md"),
        "utf8",
      );
      expect(current).toContain("Draft — pending validation and review");
      expect(current).toContain(`Correction ${generated}`);
      run = controller.start(f.ctx, f.repo, f.manifest, {
        resolution: correction(f),
      });
    }
    const result = await run.handle.wait();
    await run.done;
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(generated).toBe(3);
    const current = fs.readFileSync(
      path.join(f.manifest.directory, "spec.md"),
      "utf8",
    );
    expect(current).toContain("Correction 3");
    expect(current).not.toContain("Correction 2");
    expect(current).not.toContain("Draft — pending validation and review");
    expect(fs.existsSync(path.join(f.manifest.directory, "specs"))).toBe(false);
    expect(f.ctx.ui.input).not.toHaveBeenCalled();
    expect(f.ctx.ui.custom).not.toHaveBeenCalled();
    expect(view(f.manifest).resolutions).toEqual([]);
    const history = events(f.manifest.directory);
    expect(
      history.filter((e) => e.type === "resolution-provided"),
    ).toHaveLength(2);
    expect(
      history.findLast((e) => e.type === "spec-intent")?.data,
    ).toMatchObject({ revision: 2 });
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(f.manifest.directory, "resolutions/spec-0.response.json"),
          "utf8",
        ),
      ).resolution,
    ).toBe(input);
  }, 30000);

  it("pauses, resumes to ask, and retains the answer across another interruption", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const notify = vi.spyOn(f.ctx.ui, "notify");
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
        const context = JSON.parse(request.prompt).context;
        if (request.stage === "spec") {
          generated++;
          if (context.feedback && cancelOnce) {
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
        }
        if (request.stage === "reconcile" && !context.plans) {
          reviewed++;
          if (reviewed === 1) return rejected;
        }
      }),
    });
    const paused = controller.start(f.ctx, f.repo, f.manifest);
    await paused.done;
    expect(view(f.manifest).status).toBe("awaiting-resolution");
    expect(view(f.manifest).cancellation).toBe("drained");
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining(rejected.blockers[0]),
      "info",
    );
    expect(answers).not.toHaveBeenCalled();
    expect(
      events(f.manifest.directory).some((e) => e.type === "terminal"),
    ).toBe(false);
    const second = controller.start(f.ctx, f.repo, f.manifest, {
      resolution: correction(f),
    });
    await entered;
    second.cancel();
    await second.done;
    expect(answers).not.toHaveBeenCalled();
    expect(view(f.manifest).resolutions).toEqual([]);
    f.ctx.ui.input = async () => {
      throw new Error("Must reuse the saved answer");
    };
    const resumed = controller.start(f.ctx, f.repo, f.manifest);
    const result = await resumed.handle.wait();
    await resumed.done;
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(generated).toBe(3); // original, interrupted revision, resumed revision
    expect(reviewed).toBe(2);
    expect(answers).not.toHaveBeenCalled();
    expect(
      events(f.manifest.directory).filter(
        (e) => e.type === "resolution-required",
      ),
    ).toHaveLength(1);
  }, 45000);

  it("retains failed plan outcomes while paused instead of consuming more attempts on resume", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let calls = 0;
    const controller = new OrcaController(f.pi, {
      preflight: async () => {},
      agent: fakeAgent(spec(), async (request) => {
        const context = JSON.parse(request.prompt).context;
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
        const context = JSON.parse(request.prompt).context;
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
    ).toMatchObject({ phase: "Planning", id: "plans-1" });
  }, 30000);
});
