import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  currentExecutionScope,
  ManualRecovery,
} from "../../../src/core/execution/api.ts";
import { VERSION, validate } from "../../../src/workflows/orca/contracts.ts";
import {
  OrcaController,
  renderReport,
  renderRunReport,
  reportSchema,
  runIndicator,
} from "../../../src/workflows/orca/controller.ts";
import { contractViewNote } from "../../../src/workflows/orca/prompts.ts";
import { Runtime, worktreeName } from "../../../src/workflows/orca/runtime.ts";
import type { StageRunner } from "../../../src/workflows/orca/stage-runner.ts";
import {
  digest,
  event,
  events,
  requestCancellation,
  view,
} from "../../../src/workflows/orca/store.ts";
import {
  deadPid,
  plantLegacyLock,
  plantLock,
} from "../../core/execution/fixture.ts";
import { git } from "../../core/worktree/fixture.ts";
import {
  answer,
  breakdown,
  command,
  content,
  contextOf,
  deliveries,
  fakeAgent,
  fixture,
  options,
  spec,
} from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
async function complete(
  f: Awaited<ReturnType<typeof fixture>>,
  agent = fakeAgent(),
) {
  const controller = new OrcaController(f.pi, {
    agent,
    preflight: async () => {},
  });
  const run = controller.start(f.ctx, f.repo, f.manifest);
  const result = await run.handle.wait();
  await run.done;
  return { controller, result };
}

describe("run worktree naming", () => {
  it("names worktrees after the slug and re-adds a deleted item worktree on its surviving branch", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    // A workflow context that runs every step once, without a journal, so the
    // executor's arrival logic is exercised directly.
    const wf = {
      exec: f.pi,
      host: { pi: f.pi, ctx: f.ctx },
      signal: new AbortController().signal,
      step: async (
        _definition: unknown,
        _input: unknown,
        run: (handle: { intent(value: unknown): void }) => Promise<unknown>,
      ) => run({ intent() {} }),
    } as unknown as ConstructorParameters<typeof Runtime>[0];
    const runtime = new Runtime(wf, f.manifest, fakeAgent());
    expect(worktreeName(f.manifest, "base")).toBe("orca-two-files");
    expect(worktreeName(f.manifest, "W1")).toBe("orca-two-files-W1");
    expect(runtime.branch("W1")).toBe("feature/two-files-W1");

    const base = await runtime.snapshot("base", f.manifest.baseCommit);
    expect(base).toBe(path.join(f.bare.root, "orca-two-files"));
    expect(git(base, "rev-parse", "HEAD")).toBe(f.manifest.baseCommit);

    const item = await runtime.snapshot(
      "W1",
      f.manifest.baseCommit,
      runtime.branch("W1"),
    );
    expect(item).toBe(path.join(f.bare.root, "orca-two-files-W1"));
    fs.writeFileSync(path.join(item, "wip.txt"), "kept\n");
    git(item, "add", "wip.txt");
    git(item, "commit", "-m", "wip");
    const tip = git(item, "rev-parse", "HEAD");
    // Deleted by hand: the branch and a stale registration survive.
    fs.rmSync(item, { recursive: true, force: true });
    expect(
      await runtime.snapshot("W1", f.manifest.baseCommit, runtime.branch("W1")),
    ).toBe(item);
    expect(git(item, "rev-parse", "HEAD")).toBe(tip);
    expect(git(item, "symbolic-ref", "HEAD")).toBe(
      "refs/heads/feature/two-files-W1",
    );
    const retained = events(f.manifest.directory).filter(
      (e) =>
        e.type === "retained-worktree" &&
        (e.data as { key: string }).key === "W1",
    );
    expect(retained.map((e) => (e.data as { commit: string }).commit)).toEqual([
      f.manifest.baseCommit,
      tip,
    ]);
  }, 30000);

  it("refreshes the layout for every new run worktree, announces only the base one, and never on resume", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    // Steps whose output is already recorded return it without running,
    // as a resumed workflow's do.
    const recorded = new Map<string, unknown>();
    const wf = {
      exec: f.pi,
      host: { pi: f.pi, ctx: f.ctx },
      signal: new AbortController().signal,
      step: async (
        definition: { id: string },
        _input: unknown,
        run: (handle: { intent(value: unknown): void }) => Promise<unknown>,
      ) => {
        if (!recorded.has(definition.id))
          recorded.set(definition.id, await run({ intent() {} }));
        return recorded.get(definition.id);
      },
    } as unknown as ConstructorParameters<typeof Runtime>[0];
    const runtime = new Runtime(wf, f.manifest, fakeAgent());
    const refreshes = vi.spyOn(runtime, "refreshLayout");
    const worktreeNotices = () =>
      f.pi.appendEntry.mock.calls.filter(
        ([type]) => type === "worktree:notice",
      );

    const base = await runtime.snapshot("base", f.manifest.baseCommit);
    expect(worktreeNotices()).toEqual([
      [
        "worktree:notice",
        { level: "success", text: "Added orca-two-files on detached HEAD" },
      ],
    ]);
    await runtime.snapshot("W1", f.manifest.baseCommit, runtime.branch("W1"));
    expect(refreshes).toHaveBeenCalledTimes(2);
    expect(worktreeNotices()).toHaveLength(1);

    // Resumed: the checkout step answers from its record, so nothing was
    // created and nothing is said or refreshed.
    expect(await runtime.snapshot("base", f.manifest.baseCommit)).toBe(base);
    expect(refreshes).toHaveBeenCalledTimes(2);
    expect(worktreeNotices()).toHaveLength(1);
  }, 30000);
});
describe("feature controller with real Git and deterministic stage agents", () => {
  it("pauses omitted and weakened requirements for resolution before implementation", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const contract = spec();
    contract.items.pop();
    contract.requirements.pop();
    const { result } = await complete(f, fakeAgent(contract));
    expect(result).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Waiting for your resolution"),
    });
    expect(view(f.manifest).status).toBe("awaiting-resolution");
    // The notice names the run as /orca list takes it: by id.
    const notice = f.pi.appendEntry.mock.calls.find(
      ([type]) => type === "orca:notice",
    )?.[1] as { text: string } | undefined;
    expect(notice?.text).toContain(
      `Select ${f.manifest.id} with /orca list, then use /orca retry`,
    );
    expect(fs.existsSync(path.join(f.manifest.directory, "report.json"))).toBe(
      false,
    );
    expect(
      fs.readFileSync(path.join(f.manifest.directory, "spec.md"), "utf8"),
    ).toContain("Draft — pending validation and review");
    expect(fs.existsSync(path.join(f.manifest.directory, "spec.json"))).toBe(
      false,
    );
    expect(
      events(f.manifest.directory).some(
        (e) =>
          e.type === "stage" &&
          (e.data as { stage: string }).stage === "implement",
      ),
    ).toBe(false);
  }, 30000);
  it("binds the brief's verbatim fields into the spec and sends the brief only to spec, spec review and verification", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const requests: Array<{
      stage: string;
      context: ReturnType<typeof contextOf>;
      prompt: string;
    }> = [];
    const { result } = await complete(
      f,
      fakeAgent(spec(), async (request) => {
        requests.push({
          stage: request.stage,
          context: contextOf(request),
          prompt: request.prompt,
        });
        return undefined;
      }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    const saved = JSON.parse(
      fs.readFileSync(path.join(f.manifest.directory, "spec.json"), "utf8"),
    );
    expect(saved).toMatchObject({
      outcome: content.outcome,
      inputs: content.inputs,
      outputs: content.outputs,
      doubtRule: content.doubtRule,
      constraints: spec().constraints,
      direction: spec().direction,
    });
    const markdown = fs.readFileSync(
      path.join(f.manifest.directory, "spec.md"),
      "utf8",
    );
    expect(markdown).toContain(`## Binding\n\nOutcome: ${content.outcome}`);
    expect(markdown).toContain(
      "Constraints (binding):\n- C1: W1 writes only a.txt and W2 only b.txt",
    );
    const json = (r: (typeof requests)[number]) => JSON.parse(r.prompt);
    const reading = requests.filter(
      (r) =>
        r.stage === "spec" ||
        r.stage === "verify" ||
        (r.stage === "reconcile" && !r.context.plans),
    );
    expect(new Set(reading.map((r) => r.stage))).toEqual(
      new Set(["spec", "reconcile", "verify"]),
    );
    for (const r of reading) {
      const { brief } = json(r);
      expect(brief.constraints).toEqual([
        { id: "C1", text: content.constraints[0] },
      ]);
      expect(brief.direction).toEqual([
        { id: "D1", text: content.direction[0] },
      ]);
      expect(brief).not.toHaveProperty("checkpoint");
    }
    const rest = requests.filter((r) => !reading.includes(r));
    // One startup probe per distinct model, here the first stage's.
    expect(new Set(rest.map((r) => r.stage))).toEqual(
      new Set(["research", "plan", "reconcile", "implement", "review"]),
    );
    for (const r of rest) {
      expect(r.prompt).not.toContain(content.title);
      expect(r.prompt).not.toContain(content.constraints[0]);
      if (r.prompt.startsWith("{")) expect(json(r)).not.toHaveProperty("brief");
    }
    // Every stage that receives the contract hears once that its view
    // leaves the controller's fields out on purpose.
    for (const r of rest.filter((r) => r.stage !== "research"))
      expect(r.prompt).toContain(contractViewNote);
    for (const r of rest.filter(
      (r) => r.stage === "plan" || r.stage === "implement",
    )) {
      expect(json(r).context.contractView).toBe(contractViewNote);
      const { binding } = json(r).context.spec;
      expect(binding.rule).toContain("Binding on every stage");
      expect(binding.outcome).toBe(content.outcome);
      expect(binding.constraints).toEqual(spec().constraints);
      expect(binding.direction).toEqual(spec().direction);
      expect(binding.doubtRule).toMatch(/^prefer-smaller-scope: when/);
    }
  }, 30000);
  it("sends a brief direction the spec does not cite back to the spec stage", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const feedback: string[] = [];
    const { result } = await complete(
      f,
      fakeAgent(spec(), async (request) => {
        if (request.stage !== "spec") return undefined;
        feedback.push(contextOf(request).feedback);
        return feedback.length === 1 ? { ...spec(), direction: [] } : spec();
      }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(feedback).toHaveLength(2);
    expect(JSON.parse(feedback[1]).review).toContain(
      `Omitted approved direction D1: ${content.direction[0]}`,
    );
    expect(
      events(f.manifest.directory).find((e) => e.type === "spec-revise")?.data,
    ).toMatchObject({
      revision: 0,
      reason: expect.stringContaining("Omitted approved direction D1"),
    });
  }, 30000);
  it("keeps saying the run needs the user after it drains, until it no longer does", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const setStatus = vi.fn();
    f.ctx.ui.setStatus = setStatus;
    const contract = spec();
    contract.items.pop();
    contract.requirements.pop();
    const { controller } = await complete(f, fakeAgent(contract));
    expect(setStatus).toHaveBeenLastCalledWith("orca", "! orca needs input");

    controller.settleIndicator();
    expect(setStatus).toHaveBeenLastCalledWith("orca", "! orca needs input");

    for (const request of view(f.manifest).resolutions)
      event(f.manifest.directory, "resolution-provided", {
        id: request.id,
        response: request.file,
        digest: "answered",
      });
    controller.settleIndicator();
    expect(setStatus).toHaveBeenLastCalledWith("orca", undefined);
  }, 30000);
  it("acknowledges cross-session cancellation during a long stage, drains, and resumes pinned work", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let enter: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let first = true;
    const agent = fakeAgent(spec(), async (request) => {
      if (request.stage === "spec" && first) {
        first = false;
        enter();
        const scope = currentExecutionScope();
        await new Promise<void>((_resolve, reject) =>
          scope?.signal.addEventListener(
            "abort",
            () => reject(new Error("cancelled")),
            { once: true },
          ),
        );
      }
    });
    const controller = new OrcaController(f.pi, {
      agent,
      preflight: async () => {},
    });
    const run = controller.start(f.ctx, f.repo, f.manifest);
    await entered;
    expect(() => controller.start(f.ctx, f.repo, f.manifest)).toThrow(
      "already owned",
    );
    expect(requestCancellation(f.manifest)).toContain("awaiting owner");
    await run.done;
    const history = events(f.manifest.directory);
    expect(history.some((e) => e.type === "cancel-acknowledged")).toBe(true);
    expect(history.some((e) => e.type === "drained")).toBe(true);
    expect(view(f.manifest).status).toBe("interrupted");
    const resumed = controller.start(f.ctx, f.repo, f.manifest);
    const resumedResult = await resumed.handle.wait();
    expect(resumedResult, JSON.stringify(resumedResult)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    await resumed.done;
    expect(requestCancellation(f.manifest)).toBe("Run already finished");
    expect(() => controller.start(f.ctx, f.repo, f.manifest)).toThrow(
      "Only specification-blocked",
    );
  }, 30000);
  it("beats the run's owner lock rather than writing a heartbeat", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let enter: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const agent = fakeAgent(spec(), async (request) => {
      if (request.stage !== "spec") return undefined;
      enter();
      const scope = currentExecutionScope();
      await new Promise<void>((_resolve, reject) =>
        scope?.signal.addEventListener(
          "abort",
          () => reject(new Error("cancelled")),
          { once: true },
        ),
      );
    });
    const controller = new OrcaController(f.pi, {
      agent,
      preflight: async () => {},
    });
    const run = controller.start(f.ctx, f.repo, f.manifest);
    await entered;
    const file = path.join(f.manifest.directory, "owner", "owner.json");
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(record.token).toBe(view(f.manifest).owner?.token);
    expect(view(f.manifest).status).toBe("running-recently-observed");
    // An old mtime is beaten fresh again.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(file, old, old);
    expect(view(f.manifest).status).toBe("owned-or-uncertain");
    await vi.waitFor(
      () => expect(view(f.manifest).status).toBe("running-recently-observed"),
      { timeout: 5000 },
    );
    run.cancel();
    await run.done;
    expect(
      fs.existsSync(path.join(f.manifest.directory, "heartbeat.json")),
    ).toBe(false);
    expect(
      events(f.manifest.directory).some((e) => e.type === "heartbeat"),
    ).toBe(false);
    expect(view(f.manifest).status).toBe("interrupted");
  }, 30000);
  it("continues after a torn previous workflow journal", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let blocked = true;
    const agent = fakeAgent(spec(), async (request) => {
      if (request.stage !== "spec" || !blocked) return undefined;
      blocked = false;
      const scope = currentExecutionScope();
      await new Promise<void>((_resolve, reject) =>
        scope?.signal.addEventListener(
          "abort",
          () => reject(new Error("cancelled")),
          { once: true },
        ),
      );
    });
    const controller = new OrcaController(f.pi, {
      agent,
      preflight: async () => {},
    });
    const first = controller.start(f.ctx, f.repo, f.manifest);
    await vi.waitFor(() => expect(blocked).toBe(false));
    first.cancel();
    await first.done;
    const workflow = events(f.manifest.directory).findLast(
      (e) => e.type === "workflow",
    )?.data as { journalFile: string };
    fs.appendFileSync(workflow.journalFile, '{"type":"phase_st');
    const resumed = controller.start(f.ctx, f.repo, f.manifest);
    await resumed.done;
    expect(await resumed.handle.wait()).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
  }, 30000);
  it("cancels an optional checkpoint and requires approval again on resume", async () => {
    const f = await fixture({ ...content, checkpoint: "review-once" });
    cleanups.push(f.bare.cleanup);
    let enter: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    f.ctx.ui.select = answer(() => {
      enter();
      return new Promise(() => {});
    });
    const controller = new OrcaController(f.pi, {
      agent: fakeAgent(),
      preflight: async () => {},
    });
    const run = controller.start(f.ctx, f.repo, f.manifest);
    await entered;
    requestCancellation(f.manifest);
    await run.done;
    expect(
      events(f.manifest.directory).some(
        (e) =>
          e.type === "stage" &&
          (e.data as { stage: string }).stage === "implement",
      ),
    ).toBe(false);
    // Resuming asks again; cancelling at that second checkpoint is enough,
    // since running on to completion repeats the cross-session resume test.
    let reopened: () => void = () => {};
    const asked = new Promise<void>((resolve) => {
      reopened = resolve;
    });
    f.ctx.ui.select = answer(() => {
      reopened();
      return new Promise(() => {});
    });
    const resumed = controller.start(f.ctx, f.repo, f.manifest);
    await asked;
    requestCancellation(f.manifest);
    await resumed.done;
    expect(
      events(f.manifest.directory).some(
        (e) =>
          e.type === "stage" &&
          (e.data as { stage: string }).stage === "implement",
      ),
    ).toBe(false);
  }, 30000);
  it("leaves a live owner's lock alone, whatever its beat says", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    // This process is alive: an old beat does not make its lock stale.
    const token = plantLock(path.join(f.manifest.directory, "owner"));
    expect(view(f.manifest)).toMatchObject({
      status: "owned-or-uncertain",
      owned: true,
      owner: { token },
      lock: { verdict: "held" },
    });
    expect(requestCancellation(f.manifest)).toContain("awaiting");
    const controller = new OrcaController(f.pi);
    expect(() => controller.start(f.ctx, f.repo, f.manifest)).toThrow(
      "is held",
    );
    expect(events(f.manifest.directory)).toHaveLength(0);
  });
  it("sends no cancellation to a crashed owner, and refuses a legacy lock", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const owner = path.join(f.manifest.directory, "owner");
    plantLock(owner, { pid: await deadPid() });
    expect(view(f.manifest)).toMatchObject({
      status: "interrupted",
      owned: false,
      lock: { verdict: "stale" },
    });
    expect(requestCancellation(f.manifest)).toBe(
      "The run is interrupted; nothing is running",
    );
    expect(fs.existsSync(path.join(f.manifest.directory, "control"))).toBe(
      false,
    );
    fs.rmSync(owner, { recursive: true });
    plantLegacyLock(owner);
    expect(view(f.manifest).status).toBe("owned-or-uncertain");
    expect(requestCancellation(f.manifest)).toContain("older Orca build");
    expect(() =>
      new OrcaController(f.pi).start(f.ctx, f.repo, f.manifest),
    ).toThrow("older Orca build");
    expect(fs.existsSync(path.join(owner, "owner.jsonl"))).toBe(true);
  });
});

describe("feature review and recovery boundaries", () => {
  it("resumes an interrupted repair without reusing the old review for changed contents", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let repairCalls = 0;
    const agent = fakeAgent(spec(), async (request) => {
      const input = contextOf(request);
      if (
        request.stage === "review" &&
        input.item?.id === "W1" &&
        !input.previous.findings.length
      )
        return {
          findings: [
            {
              id: "F1",
              severity: "high",
              location: "a.txt:1",
              rationale: "Needs repair",
              disposition: "open",
              evidence: "current diff",
              fixLocation: "local-code",
            },
          ],
        };
      if (
        request.stage === "repair" &&
        input.item?.id === "W1" &&
        ++repairCalls === 1
      ) {
        fs.writeFileSync(
          path.join(request.options.cwd as string, "a.txt"),
          "partial repair\n",
        );
        // Isolate W1's repair interruption from W2's Git publication.
        await vi.waitFor(
          () => {
            expect(
              events(f.manifest.directory).some(
                (entry) =>
                  entry.type === "delivered" &&
                  (entry.data as { item: string }).item === "W2",
              ),
            ).toBe(true);
          },
          { timeout: 10000 },
        );
        entered();
        await new Promise<void>((_resolve, reject) =>
          currentExecutionScope()?.signal.addEventListener(
            "abort",
            () => reject(new Error("cancelled")),
            { once: true },
          ),
        );
      }
    });
    const controller = new OrcaController(f.pi, {
      agent,
      preflight: async () => {},
    });
    const run = controller.start(f.ctx, f.repo, f.manifest);
    await started;
    requestCancellation(f.manifest);
    await run.done;
    const resumed = controller.start(f.ctx, f.repo, f.manifest);
    const resumedResult = await resumed.handle.wait();
    expect(resumedResult, JSON.stringify(resumedResult)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    await resumed.done;
    expect(repairCalls).toBe(2);
    expect(
      events(f.manifest.directory).filter(
        (e) => e.type === "review" && (e.data as { key: string }).key === "W1",
      ),
    ).toHaveLength(2);
  }, 30000);
  it("gives open medium/low findings one repair round, then reports them without blocking", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let repairs = 0;
    const agent = fakeAgent(spec(), async (request) => {
      const input = contextOf(request);
      if (request.stage === "repair" && input.item?.id === "W1") repairs++;
      // A reviewer that finds a fresh nit every round never converges.
      if (request.stage === "review" && input.item?.id === "W1")
        return {
          findings: [
            {
              id: `F${input.previous.findings.length + repairs}`,
              severity: "medium",
              location: "a.txt:1",
              rationale: "Could be tidier",
              disposition: "open",
              evidence: "current diff",
              fixLocation: "local-code",
            },
          ],
        };
    });
    const { result } = await complete(f, agent);
    expect(result).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(repairs).toBe(1);
    const markdown = fs.readFileSync(
      path.join(f.manifest.directory, "report.md"),
      "utf8",
    );
    expect(markdown).toContain(
      "## Unresolved findings\n\n- W1 F2 (medium, open) a.txt:1 — Could be tidier",
    );
    expect(markdown).not.toContain("W1 F0");
  }, 30000);
  it("runs the project checks before each review and hands their failures to repair", async () => {
    // Fails while W1's file says "broken"; passes where there is no a.txt.
    const marked = {
      id: "marked",
      command: "sh",
      args: ["-c", "! grep -q broken a.txt 2>/dev/null"],
      timeout: 10000,
    };
    const f = await fixture(undefined, {
      ...options(),
      checks: [command, marked],
    });
    cleanups.push(f.bare.cleanup);
    const contract = spec();
    contract.items[0].integrationChecks = ["project", "marked"];
    const reviews: Array<{ id: string; checks: unknown; prompt: string }> = [];
    const repairs: string[] = [];
    const agent = fakeAgent(contract, async (request) => {
      const input = contextOf(request);
      if (request.stage === "implement" && input.item.id === "W1") {
        fs.writeFileSync(
          path.join(request.options.cwd as string, "a.txt"),
          "broken\n",
        );
        return { message: "feat: a", summary: "Wrote a", blockers: [] };
      }
      if (request.stage === "review")
        reviews.push({
          id: input.item.id,
          checks: input.checks,
          prompt: request.prompt,
        });
      if (request.stage === "repair") repairs.push(request.prompt);
    });
    const { result } = await complete(f, agent);
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    const w1 = reviews.filter((r) => r.id === "W1");
    expect(w1[0].checks).toMatchObject([
      { id: "A1", ok: true },
      { id: "project", ok: true },
      { id: "marked", ok: false },
    ]);
    expect(w1[1].checks).toMatchObject([
      { id: "A1", ok: true },
      { id: "project", ok: true },
      { id: "marked", ok: true },
    ]);
    expect(
      reviews.find((r) => r.id === "W2")?.checks as Array<{ id: string }>,
    ).toMatchObject([{ id: "A2" }, { id: "project" }]);
    expect(w1[0].prompt).toContain("evidence, not requests");
    expect(w1[0].prompt).not.toContain("integrationChecks");
    expect(w1[0].prompt).not.toContain(content.title);
    expect(repairs).toHaveLength(1);
    expect(repairs[0]).toContain(
      "### marked (`sh -c ! grep -q broken a.txt 2>/dev/null`): FAILED",
    );
  }, 30000);
  it("escalates a blocking finding whose fix belongs outside the item without a repair round", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let repairs = 0;
    const agent = fakeAgent(spec(), async (request) => {
      const input = contextOf(request);
      if (request.stage === "repair") repairs++;
      if (request.stage === "review" && input.item.id === "W1")
        return {
          findings: [
            {
              id: "F1",
              severity: "high",
              location: "spec interfaces",
              rationale: "The interface contradicts S1",
              disposition: "open",
              evidence: "spec",
              fixLocation: "spec-interfaces",
            },
          ],
        };
    });
    const { result } = await complete(f, agent);
    expect(result).toMatchObject({
      status: "completed",
      value: {
        status: "blocked",
        items: [
          {
            id: "W1",
            status: "failed",
            detail: expect.stringContaining(
              "Contract amendment required: review of W1 found what its own files cannot fix: F1 (high, spec-interfaces)",
            ),
          },
          { id: "W2", status: "succeeded" },
        ],
      },
    });
    expect(repairs).toBe(0);
  }, 30000);
  it("stops on a blocking finding repeated over a repair that changed nothing", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let repairs = 0;
    // The deadlock the runs hit: a finding no code change answers, and a
    // repair that reruns CI and changes nothing.
    const agent = fakeAgent(spec(), async (request) => {
      const input = contextOf(request);
      if (request.stage === "repair" && input.item.id === "W1") {
        repairs++;
        return {
          message: "feat: a",
          summary: "Ran CI; it passes",
          blockers: [],
          declines: [],
        };
      }
      if (request.stage === "review" && input.item.id === "W1")
        return {
          findings: [
            {
              id: "F1",
              severity: "high",
              location: "W1 validation",
              rationale: "No integration-ci evidence",
              disposition: "open",
              evidence: "none supplied",
              fixLocation: "local-code",
            },
          ],
        };
    });
    const { result } = await complete(f, agent);
    expect(result).toMatchObject({
      status: "completed",
      value: {
        status: "blocked",
        items: [
          {
            id: "W1",
            status: "failed",
            detail: expect.stringContaining(
              "Unresolvable finding on W1: the repair left the reviewed tree unchanged and the review repeated F1 (high, local-code)",
            ),
          },
          { id: "W2", status: "succeeded" },
        ],
      },
    });
    expect(repairs).toBe(1);
    const markdown = fs.readFileSync(
      path.join(f.manifest.directory, "report.md"),
      "utf8",
    );
    expect(markdown).toContain(
      "- W1: failed Error: Unresolvable finding on W1",
    );
  }, 30000);
  it("hands a repair's declines to the next review, which may drop the finding", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const reason = "S1 asks for exactly this text";
    const seen: Array<{ declines: unknown; prompt: string }> = [];
    const agent = fakeAgent(spec(), async (request) => {
      const input = contextOf(request);
      if (request.stage === "repair" && input.item.id === "W1")
        return {
          message: "feat: a",
          summary: "Declined F1",
          blockers: [],
          declines: [
            { finding: "F1", reason },
            { finding: "F9", reason: "No such finding" },
          ],
        };
      if (request.stage === "review" && input.item.id === "W1") {
        seen.push({ declines: input.declines, prompt: request.prompt });
        if (!input.previous.findings.length)
          return {
            findings: [
              {
                id: "F1",
                severity: "high",
                location: "a.txt:1",
                rationale: "Wrong text",
                disposition: "open",
                evidence: "diff",
                fixLocation: "local-code",
              },
            ],
          };
      }
    });
    const { result } = await complete(f, agent);
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(seen).toHaveLength(2);
    expect(seen[0].declines).toEqual([]);
    // Only declines of findings the review raised travel on.
    expect(seen[1].declines).toEqual([{ finding: "F1", reason }]);
    expect(seen[1].prompt).toContain(`- F1: ${reason}`);
    const saved = events(f.manifest.directory).filter(
      (e) =>
        e.type === "review" &&
        (e.data as { key: string; round: number }).key === "W1",
    );
    expect(
      saved.map((e) => (e.data as { declines: unknown }).declines),
    ).toEqual([[], [{ finding: "F1", reason }]]);
  }, 30000);
  it("repairs again when the review rebuts a decline", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let repairs = 0;
    const agent = fakeAgent(spec(), async (request) => {
      const input = contextOf(request);
      if (request.stage === "repair" && input.item.id === "W1") {
        // The first repair declines and changes nothing; the second fixes.
        if (++repairs === 1)
          return {
            message: "feat: a",
            summary: "Declined F1",
            blockers: [],
            declines: [{ finding: "F1", reason: "Looks right to me" }],
          };
        fs.writeFileSync(
          path.join(request.options.cwd as string, "a.txt"),
          "fixed\n",
        );
        return {
          message: "feat: a",
          summary: "Fixed F1",
          blockers: [],
          declines: [],
        };
      }
      if (request.stage === "review" && input.item.id === "W1" && repairs < 2)
        return {
          findings: [
            {
              id: "F1",
              severity: "high",
              location: "a.txt:1",
              rationale: "Wrong text",
              disposition: "open",
              evidence: "diff",
              fixLocation: "local-code",
              ...(repairs === 1
                ? { rebuttal: "S1 says the file holds 'fixed'" }
                : {}),
            },
          ],
        };
    });
    const { result } = await complete(f, agent);
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(repairs).toBe(2);
  }, 30000);
  it("stops when a check fails again over a repair that changed nothing", async () => {
    const marked = {
      id: "marked",
      command: "sh",
      args: ["-c", "! grep -q broken a.txt 2>/dev/null"],
      timeout: 10000,
    };
    const f = await fixture(undefined, {
      ...options(),
      checks: [command, marked],
    });
    cleanups.push(f.bare.cleanup);
    const contract = spec();
    contract.items[0].integrationChecks = ["project", "marked"];
    let repairs = 0;
    const agent = fakeAgent(contract, async (request) => {
      const input = contextOf(request);
      if (
        (request.stage === "implement" || request.stage === "repair") &&
        input.item.id === "W1"
      ) {
        if (request.stage === "repair") repairs++;
        fs.writeFileSync(
          path.join(request.options.cwd as string, "a.txt"),
          "broken\n",
        );
        return {
          message: "feat: a",
          summary: "Wrote a",
          blockers: [],
          ...(request.stage === "repair" ? { declines: [] } : {}),
        };
      }
    });
    const { result } = await complete(f, agent);
    expect(result).toMatchObject({
      status: "completed",
      value: {
        status: "blocked",
        items: [
          {
            id: "W1",
            status: "failed",
            detail: expect.stringContaining(
              "Unresolvable finding on W1: the repair left the reviewed tree unchanged and check marked failed again",
            ),
          },
          { id: "W2", status: "succeeded" },
        ],
      },
    });
    expect(repairs).toBe(1);
  }, 30000);
  it("reads findings saved before fix locations and reports where a fix belongs", () => {
    const report = {
      version: VERSION,
      runId: "run",
      status: "blocked" as const,
      commit: "c",
      branch: "b",
      branchVerified: true,
      coverage: [],
      items: [],
      blockers: [],
      retained: [],
      evidence: "dir",
      findings: [
        {
          item: "W1",
          round: 0,
          findings: [
            {
              id: "F1",
              severity: "medium" as const,
              location: "a.txt:1",
              rationale: "Saved before fix locations",
              disposition: "open" as const,
              evidence: "diff",
            },
            {
              id: "F2",
              severity: "low" as const,
              location: "spec",
              rationale: "Interface name drifts",
              disposition: "open" as const,
              evidence: "spec",
              fixLocation: "spec-interfaces" as const,
            },
          ],
        },
      ],
      deviations: [],
      cleanupErrors: [],
    };
    const markdown = renderReport(validate(reportSchema, report, "report"));
    expect(markdown).toContain(
      "- W1 F1 (medium, open) a.txt:1 — Saved before fix locations",
    );
    expect(markdown).toContain(
      "- W1 F2 (low, open, fix in spec-interfaces) spec — Interface name drifts",
    );
  });
  it("repairs whole-feature verification and verifies the new immutable tip again", async () => {
    // One repair round is all this needs; each extra round is a full verification.
    const f = await fixture(undefined, { ...options(), repairRounds: 1 });
    cleanups.push(f.bare.cleanup);
    let verifications = 0;
    const agent = fakeAgent(spec(), async (request) => {
      if (request.stage === "verify" && ++verifications === 1)
        return {
          coverage: content.requirements.map((r) => ({
            briefId: r.id,
            met: false,
            evidence: "Needs final repair",
          })),
          blockers: ["Repair final acceptance"],
        };
    });
    const { result } = await complete(f, agent);
    expect(result).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(verifications).toBe(2);
    expect(
      events(f.manifest.directory).filter((e) => e.type === "delivered"),
    ).toHaveLength(3);
  }, 30000);
  it("keeps passing branch checks separate from unmet coverage", async () => {
    // Coverage never becomes met, so any repair round only repeats verification.
    const f = await fixture(undefined, { ...options(), repairRounds: 0 });
    cleanups.push(f.bare.cleanup);
    const agent = fakeAgent(spec(), async (request) => {
      if (request.stage === "verify")
        return {
          coverage: [{ briefId: "R1", met: true, evidence: "a.txt exists" }],
          blockers: [],
        };
    });
    const { result } = await complete(f, agent);
    expect(result).toMatchObject({
      status: "completed",
      value: {
        status: "blocked",
        branchVerified: true,
        coverage: [
          { briefId: "R1", met: true },
          { briefId: "R2", met: false },
        ],
      },
    });
  }, 30000);
  it("rejects a reviewer that mutates reviewed content, preserving independent progress and blocking descendants", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const contract = spec();
    contract.items.push({
      ...contract.items[0],
      id: "W3",
      files: ["c.txt"],
      dependencies: ["W1"],
      acceptance: [
        { ...contract.items[0].acceptance[0], id: "A3", args: ["-f", "c.txt"] },
      ],
    });
    const agent = fakeAgent(contract, async (request) => {
      const input = contextOf(request);
      if (request.stage === "review" && input.item?.id === "W1")
        fs.writeFileSync(
          path.join(request.options.cwd as string, "a.txt"),
          "changed during review\n",
        );
    });
    const { result } = await complete(f, agent);
    expect(result).toMatchObject({
      status: "completed",
      value: {
        status: "blocked",
        items: [
          {
            id: "W1",
            status: "failed",
            detail: "Error: Reviewed content changed during review",
          },
          { id: "W2", status: "succeeded" },
          { id: "W3", status: "blocked" },
        ],
      },
    });
    // A blocked item is never planned: its wave waits on a delivery that never came.
    const history = events(f.manifest.directory);
    expect(
      history.filter(
        (e) =>
          (e.type === "stage" || e.type === "retained-worktree") &&
          (e.data as { key: string }).key.startsWith("W3"),
      ),
    ).toEqual([]);
  }, 30000);
});

describe("readiness waves", () => {
  /** What a planner saw: its item, checkout, tip, and what was delivered. */
  interface Planned {
    id: string;
    cwd: string;
    tip: string;
    files: string[];
    delivered: string[];
  }
  function recordPlans(
    f: Awaited<ReturnType<typeof fixture>>,
    planned: Planned[],
  ) {
    return (request: Parameters<StageRunner>[0]) => {
      const context = contextOf(request);
      const cwd = request.options.cwd as string;
      planned.push({
        id: context.item.id,
        cwd,
        tip: context.tip,
        files: ["a.txt", "b.txt", "c.txt", "d.txt"].filter((file) =>
          fs.existsSync(path.join(cwd, file)),
        ),
        delivered: [...deliveries(f.manifest.directory).keys()],
      });
    };
  }
  it("plans a dependency chain one wave at a time, each in a checkout holding what it depends on", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const planned: Planned[] = [];
    const record = recordPlans(f, planned);
    const reconciled: unknown[] = [];
    const { result } = await complete(
      f,
      fakeAgent(breakdown([[], ["W1"], ["W2"]]), async (request) => {
        const context = contextOf(request);
        if (request.stage === "plan") record(request);
        if (request.stage === "reconcile" && context.plans)
          reconciled.push(context.plans);
      }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    const delivered = deliveries(f.manifest.directory);
    const worktree = (id: string) =>
      path.join(f.bare.root, worktreeName(f.manifest, id));
    expect(planned).toEqual([
      {
        id: "W1",
        cwd: worktree("W1"),
        tip: f.manifest.baseCommit,
        files: [],
        delivered: [],
      },
      {
        id: "W2",
        cwd: worktree("W2"),
        tip: delivered.get("W1"),
        files: ["a.txt"],
        delivered: ["W1"],
      },
      {
        id: "W3",
        cwd: worktree("W3"),
        tip: delivered.get("W2"),
        files: ["a.txt", "b.txt"],
        delivered: ["W1", "W2"],
      },
    ]);
    // One-item waves take no reconciliation, and no plan is looked at twice.
    expect(reconciled).toEqual([]);
    const keys = events(f.manifest.directory)
      .filter((e) => e.type === "stage")
      .map((e) => (e.data as { key: string }).key);
    expect(keys.filter((key) => key.includes("plan"))).toEqual([
      "W1/plan-0",
      "W2/plan-0",
      "W3/plan-0",
    ]);
    // Planning is part of implementation now.
    expect(
      events(f.manifest.directory)
        .filter((e) => e.type === "phase")
        .map((e) => (e.data as { phase: string }).phase),
    ).toEqual(["Preflight", "Specification", "Implementation", "Verification"]);
  }, 45000);
  it("plans the items of one wave side by side and reconciles them together", async () => {
    const f = await fixture(undefined, { ...options(), concurrency: 4 });
    cleanups.push(f.bare.cleanup);
    const planned: Planned[] = [];
    const record = recordPlans(f, planned);
    const reconciled: string[][] = [];
    let inFlight = 0;
    const overlap = new Map<string, number>();
    const { result } = await complete(
      f,
      fakeAgent(breakdown([[], [], ["W1"], ["W1"]]), async (request) => {
        const context = contextOf(request);
        if (request.stage === "plan") {
          record(request);
          inFlight++;
          overlap.set(
            context.item.id,
            Math.max(overlap.get(context.item.id) ?? 0, inFlight),
          );
          await new Promise((resolve) => setTimeout(resolve, 200));
          overlap.set(
            context.item.id,
            Math.max(overlap.get(context.item.id) ?? 0, inFlight),
          );
          inFlight--;
        }
        if (request.stage === "reconcile" && context.plans)
          reconciled.push(context.plans.map((p: { id: string }) => p.id));
      }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(Object.fromEntries(overlap)).toEqual({
      W1: 2,
      W2: 2,
      W3: 2,
      W4: 2,
    });
    expect(reconciled).toEqual([
      ["W1", "W2"],
      ["W3", "W4"],
    ]);
    const tip = deliveries(f.manifest.directory).get("W1");
    for (const id of ["W3", "W4"])
      expect(planned.find((p) => p.id === id)).toMatchObject({
        files: expect.arrayContaining(["a.txt"]),
        delivered: expect.arrayContaining(["W1"]),
      });
    // Both are planned against the one tip their wave captured.
    expect(
      new Set(planned.filter((p) => p.id >= "W3").map((p) => p.tip)).size,
    ).toBe(1);
    expect(tip).toBeDefined();
    expect(
      events(f.manifest.directory)
        .filter((e) => e.type === "stage")
        .map((e) => (e.data as { key: string }).key)
        .filter((key) => key.startsWith("plans/")),
    ).toEqual(["plans/W1+W2/reconcile-0", "plans/W3+W4/reconcile-0"]);
  }, 45000);
  it("replays delivered waves on resume and plans only the wave it was interrupted in again", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const calls: string[] = [];
    let interrupted = false;
    const agent = fakeAgent(
      breakdown([[], ["W1"], ["W2"]]),
      async (request) => {
        const context = contextOf(request);
        if (request.stage === "plan" || request.stage === "implement")
          calls.push(`${request.stage} ${context.item.id}`);
        if (
          request.stage === "plan" &&
          context.item.id === "W3" &&
          !interrupted
        ) {
          interrupted = true;
          entered();
          await new Promise<void>((_resolve, reject) =>
            currentExecutionScope()?.signal.addEventListener(
              "abort",
              () => reject(new Error("cancelled")),
              { once: true },
            ),
          );
        }
      },
    );
    const controller = new OrcaController(f.pi, {
      agent,
      preflight: async () => {},
    });
    const run = controller.start(f.ctx, f.repo, f.manifest);
    await started;
    requestCancellation(f.manifest);
    await run.done;
    expect(view(f.manifest).status).toBe("interrupted");
    const resumed = controller.start(f.ctx, f.repo, f.manifest);
    const result = await resumed.handle.wait();
    await resumed.done;
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(calls).toEqual([
      "plan W1",
      "implement W1",
      "plan W2",
      "implement W2",
      "plan W3",
      "plan W3",
      "implement W3",
    ]);
  }, 45000);
  it("refuses to resume a run that planned every item up front", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    // What an older build journaled between specification and implementation.
    event(f.manifest.directory, "phase", { phase: "Planning" });
    let calls = 0;
    const { result } = await complete(
      f,
      fakeAgent(spec(), async () => {
        calls++;
        return undefined;
      }),
    );
    expect(result).toMatchObject({
      status: "completed",
      value: {
        status: "blocked",
        blockers: [
          expect.stringContaining(
            "before Orca planned items in readiness waves",
          ),
        ],
      },
    });
    expect(calls).toBe(0);
  }, 30000);
});

/** An agent that moves the deliverable under W1's first review, so W1's publication conflicts. */
function competingWriter(f: Awaited<ReturnType<typeof fixture>>) {
  let moved = false;
  return fakeAgent(spec(), async (request) => {
    const input = contextOf(request);
    if (request.stage === "review" && input.item?.id === "W1" && !moved) {
      moved = true;
      const external = path.join(f.bare.root, "external-writer");
      git(
        f.bare.commonDir,
        "worktree",
        "add",
        "--detach",
        external,
        f.manifest.targetRef,
      );
      fs.writeFileSync(path.join(external, "a.txt"), "competing content\n");
      git(external, "add", "a.txt");
      git(external, "commit", "-m", "test: concurrent ref writer");
      git(
        f.bare.commonDir,
        "update-ref",
        f.manifest.targetRef,
        git(external, "rev-parse", "HEAD"),
      );
      git(f.bare.commonDir, "worktree", "remove", external);
    }
  });
}
describe("feature publication evidence", () => {
  it("repairs conflicts in a separate worktree while retaining the failed candidate", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const { result } = await complete(f, competingWriter(f));
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    expect(
      events(f.manifest.directory).some(
        (e) =>
          e.type === "review" &&
          (e.data as { key: string }).key.includes("conflict"),
      ),
    ).toBe(true);
    expect(
      fs
        .readdirSync(f.bare.root)
        .some((name) => name.startsWith("candidate-two-files-W1-")),
    ).toBe(true);
  }, 30000);
  it("reports only the worktrees and candidates its own records name", async () => {
    const f = await fixture(structuredClone(content), {
      ...options(),
      slug: "auth",
    });
    cleanups.push(f.bare.cleanup);
    // Another run slugged `auth-v2` shares every name prefix this run uses.
    const foreign = [
      "orca-auth-v2",
      "orca-auth-v2-W1",
      "candidate-auth-v2-W1-0",
    ];
    for (const name of foreign) fs.mkdirSync(path.join(f.bare.root, name));
    const { result } = await complete(f, competingWriter(f));
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    if (result.status !== "completed") return;
    const history = events(f.manifest.directory);
    const recorded = history
      .filter((e) => e.type === "retained-worktree")
      .map((e) => (e.data as { cwd: string }).cwd);
    const candidates = history
      .filter((e) => e.type === "integration")
      .map((e) =>
        path.join(
          f.bare.root,
          `candidate-${(e.data as { operationId: string }).operationId}`,
        ),
      );
    expect(result.value.retained).toContain(
      path.join(f.bare.root, "orca-auth"),
    );
    expect(result.value.retained).toContain(
      path.join(f.bare.root, "candidate-auth-W1-0"),
    );
    for (const cwd of result.value.retained) {
      expect([...recorded, ...candidates]).toContain(cwd);
      expect(fs.existsSync(cwd)).toBe(true);
    }
    for (const name of foreign)
      expect(result.value.retained).not.toContain(path.join(f.bare.root, name));
  }, 30000);
  it("does not revoke successful delivery when worktree cleanup fails", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const agent = fakeAgent(spec(), async (request) => {
      const input = contextOf(request);
      if (request.stage === "review" && input.item?.id === "W1")
        git(
          f.bare.commonDir,
          "worktree",
          "lock",
          request.options.cwd as string,
        );
    });
    const { result } = await complete(f, agent);
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    if (result.status === "completed") {
      expect(result.value.cleanupErrors).toHaveLength(1);
      expect(result.value.retained.some((cwd) => cwd.endsWith("-W1"))).toBe(
        true,
      );
    }
  }, 30000);
  it("blocks publication when an external client occupies the deliverable", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let occupied = false;
    const agent = fakeAgent(spec(), async (request) => {
      const input = contextOf(request);
      if (request.stage === "review" && input.item?.id && !occupied) {
        occupied = true;
        git(
          f.bare.commonDir,
          "worktree",
          "add",
          path.join(f.bare.root, "external-checkout"),
          f.manifest.targetRef.replace("refs/heads/", ""),
        );
      }
    });
    const { result } = await complete(f, agent);
    expect(result).toMatchObject({
      status: "completed",
      value: { status: "blocked" },
    });
    expect(
      events(f.manifest.directory).filter((e) => e.type === "delivered"),
    ).toHaveLength(0);
  }, 30000);
});

describe("nested ownership recovery", () => {
  it("releases ownership after a recovery failure that drained cleanly", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const controller = new OrcaController(f.pi, {
      agent: fakeAgent(),
      preflight: async () => {
        throw new ManualRecovery("candidate no longer matches");
      },
    });
    const run = controller.start(f.ctx, f.repo, f.manifest);
    await run.done;
    expect(fs.existsSync(path.join(f.manifest.directory, "owner"))).toBe(false);
    const types = events(f.manifest.directory).map((e) => e.type);
    expect(types.slice(-3)).toEqual([
      "recovery-required",
      "drained",
      "interrupted",
    ]);
    expect(view(f.manifest).status).toBe("interrupted");
  });
  it("retains feature ownership and target exclusion when a nested operation cannot establish drain", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const agent = fakeAgent(spec(), async (request) => {
      if (request.stage !== "spec") return undefined;
      currentExecutionScope()?.registerChild({
        kill() {},
        drain: async () => {
          throw new ManualRecovery("nested process group still exists");
        },
      });
      return undefined;
    });
    const controller = new OrcaController(f.pi, {
      agent,
      preflight: async () => {},
    });
    const run = controller.start(f.ctx, f.repo, f.manifest);
    await expect(run.done).rejects.toThrow("nested process group still exists");
    expect(fs.existsSync(path.join(f.manifest.directory, "owner"))).toBe(true);
    expect(events(f.manifest.directory).some((e) => e.type === "drained")).toBe(
      false,
    );
    expect(() => controller.start(f.ctx, f.repo, f.manifest)).toThrow(
      "is held",
    );
  });
});

describe("worktree provisioning", () => {
  /** A secret every run worktree may receive (ignored through the shared exclude) and a setup script. */
  function provisioned(
    f: Awaited<ReturnType<typeof fixture>>,
    setup: string,
  ): void {
    fs.appendFileSync(path.join(f.bare.commonDir, "info", "exclude"), ".env\n");
    const orca = path.join(f.bare.root, ".orca");
    fs.mkdirSync(path.join(orca, "secrets"), { recursive: true });
    fs.writeFileSync(path.join(orca, "secrets", ".env"), "TOKEN=1\n");
    fs.writeFileSync(path.join(orca, "setup"), `${setup}\n`);
  }
  const hasSecret = (cwd: string) => {
    try {
      return fs.lstatSync(path.join(cwd, ".env")).isSymbolicLink();
    } catch {
      return false;
    }
  };

  it("delivers parallel work in provisioned worktrees, strips secrets for review, and leaves user files unchanged", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    fs.writeFileSync(
      path.join(f.bare.main, "user.txt"),
      "unfinished user work",
    );
    const head = git(f.bare.main, "rev-parse", "HEAD");
    provisioned(
      f,
      'echo "$ORCA_ARRIVAL" >> "$ORCA_REPO_ROOT/provisioned-$(basename "$PWD")"',
    );
    const marker = (cwd: string) =>
      path.join(f.bare.root, `provisioned-${path.basename(cwd)}`);
    const seen: Array<{
      stage: string;
      secret: boolean;
      provisioned: boolean;
    }> = [];
    const { result } = await complete(
      f,
      fakeAgent(spec(), async (request) => {
        const cwd = request.options.cwd as string;
        seen.push({
          stage: request.stage,
          secret: hasSecret(cwd),
          provisioned: fs.existsSync(marker(cwd)),
        });
        return undefined;
      }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete", branchVerified: true },
    });
    // Every stage ran in a provisioned worktree; only review ran without secrets.
    expect(seen.every((s) => s.provisioned)).toBe(true);
    expect(seen.filter((s) => s.stage === "review").length).toBeGreaterThan(0);
    for (const s of seen)
      expect(s.secret, JSON.stringify(s)).toBe(s.stage !== "review");
    expect(
      fs.readFileSync(marker(path.join(f.bare.root, "orca-two-files")), "utf8"),
    ).toBe("created\n");
    const candidates = fs
      .readdirSync(f.bare.root)
      .filter((name) => name.startsWith("provisioned-candidate-"));
    expect(candidates.length).toBeGreaterThan(0);
    for (const name of candidates)
      expect(fs.readFileSync(path.join(f.bare.root, name), "utf8")).toBe(
        "integrate\n",
      );
    const keys = events(f.manifest.directory)
      .filter((e) => e.type === "provision")
      .map((e) => (e.data as { key: string }).key);
    expect(keys).toEqual(
      expect.arrayContaining(["base", "W1", "W2", "verification-0"]),
    );
    expect(keys.some((key) => key.startsWith("integration/"))).toBe(true);
    expect(
      events(f.manifest.directory).filter((e) => e.type === "cleanup-error"),
    ).toEqual([]);
    // Delivery lands on the target ref only, after checked integration.
    expect(git(f.bare.main, "rev-parse", "HEAD")).toBe(head);
    expect(fs.readFileSync(path.join(f.bare.main, "user.txt"), "utf8")).toBe(
      "unfinished user work",
    );
    expect(git(f.bare.commonDir, "show", `${f.manifest.targetRef}:a.txt`)).toBe(
      "a.txt",
    );
    expect(git(f.bare.commonDir, "show", `${f.manifest.targetRef}:b.txt`)).toBe(
      "b.txt",
    );
    expect(
      events(f.manifest.directory).filter((e) => e.type === "delivered"),
    ).toHaveLength(2);
    expect(view(f.manifest).status).toBe("finished");
    expect(fs.existsSync(path.join(f.bare.main, ".pi"))).toBe(false);
  }, 60000);

  it("warns when provisioning leaves a fresh worktree dirty", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    provisioned(f, "echo out > leftover.txt");
    const wf = {
      exec: f.pi,
      host: { pi: f.pi, ctx: f.ctx },
      signal: new AbortController().signal,
      step: async (
        _definition: unknown,
        _input: unknown,
        run: (handle: { intent(value: unknown): void }) => Promise<unknown>,
      ) => run({ intent() {} }),
    } as unknown as ConstructorParameters<typeof Runtime>[0];
    const runtime = new Runtime(wf, f.manifest, fakeAgent());
    await runtime.snapshot("base", f.manifest.baseCommit);
    const provision = events(f.manifest.directory).find(
      (e) => e.type === "provision",
    );
    expect(provision?.data).toMatchObject({
      outcome: "ok",
      warning:
        "Provisioning: ok; it left the tree dirty (run /orca doctor): ?? leftover.txt",
    });
  });

  it("journals a failed provision and tells the next stage in that worktree", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    provisioned(f, "echo 'npm ERR! missing token' >&2; exit 3");
    const prompts = new Map<string, string[]>();
    const { result } = await complete(
      f,
      fakeAgent(spec(), async (request) => {
        const cwd = request.options.cwd as string;
        // Review and repair prompts are composed text; the rest are JSON.
        const line = request.prompt.startsWith("{")
          ? JSON.parse(request.prompt).provisioning
          : request.prompt.match(/^Provisioning: .*$/m)?.[0];
        prompts.set(cwd, [...(prompts.get(cwd) ?? []), line ?? ""]);
        return undefined;
      }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "completed",
      value: { status: "complete" },
    });
    const failed = events(f.manifest.directory).find(
      (e) =>
        e.type === "provision" && (e.data as { key: string }).key === "base",
    );
    expect(failed?.data).toMatchObject({
      arrival: "created",
      outcome: "failed",
      rc: 3,
      warning: "Provisioning: FAILED (rc 3) — npm ERR! missing token",
    });
    const base = prompts.get(path.join(f.bare.root, "orca-two-files")) ?? [];
    expect(base[0]).toBe(
      "Provisioning: FAILED (rc 3) — npm ERR! missing token",
    );
    expect(base.slice(1).every((line) => line === "")).toBe(true);
  }, 60000);
});
describe("footer indicator", () => {
  it("renders per-stage usage from the sidecars without storing it in report.json", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    let n = 0;
    // Each stage leaves the sidecar a real spawn would, with its spend.
    const agent = fakeAgent(spec(), async (request) => {
      const dir = request.options.storageRoot as string;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `agent-${n++}.json`),
        JSON.stringify({
          id: `agent-${n}`,
          name: `orca-${request.stage}`,
          description: "",
          pid: null,
          model: null,
          cwd: "/",
          status: "completed",
          startedAt: new Date().toISOString(),
          usage: {
            input: 100,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            cost: 0.01,
          },
        }),
      );
      return undefined;
    });
    const { result } = await complete(f, agent);
    expect(result.status).toBe("completed");
    const markdown = fs.readFileSync(
      path.join(f.manifest.directory, "report.md"),
      "utf8",
    );
    expect(markdown).toContain("## Usage");
    expect(markdown).toMatch(/\| implement \| 200 in · 20 out .* \| 2 \|/);
    expect(markdown).toContain("Unreported attempts: 0");
    expect(markdown).toContain("Research agents run before the run exists");
    const file = path.join(f.manifest.directory, "report.json");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved).not.toHaveProperty("usage");
    const ready = events(f.manifest.directory).findLast(
      (e) => e.type === "report-ready",
    )?.data as { digest: string };
    expect(digest(saved)).toBe(ready.digest);
    // Rendering again, as orca_run status does, changes nothing saved.
    renderRunReport(f.manifest, saved);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(saved);
    // A report from before usage accounting still validates.
    expect(() =>
      validate(reportSchema, { ...saved, usage: "unavailable" }, "report"),
    ).not.toThrow();
    expect(renderReport(saved)).toContain("Token usage: unavailable");
  }, 30000);
  it("condenses the executing run into a short footer indicator", () => {
    const state = (patch: object) =>
      ({
        phase: "Setup",
        items: [],
        resolutions: [],
        cancellation: "none",
        ...patch,
      }) as unknown as Parameters<typeof runIndicator>[0];
    expect(runIndicator(state({ phase: "Specification" }), 0)).toBe(
      "⠋ orca spec",
    );
    expect(runIndicator(state({ phase: "Planning" }), 1)).toBe("⠙ orca plan");
    expect(runIndicator(state({ phase: "Setup" }), 10)).toBe("⠋ orca setup");
    expect(
      runIndicator(
        state({
          phase: "Implementation",
          items: [{ stage: "succeeded" }, { stage: "implement" }],
        }),
        0,
      ),
    ).toBe("⠋ orca implement 1/2");
    expect(
      runIndicator(
        state({
          phase: "Planning",
          resolutions: [{}],
          cancellation: "cancelling",
        }),
        0,
      ),
    ).toBe("! orca needs input");
    expect(runIndicator(state({ cancellation: "requested" }), 0)).toBe(
      "■ orca cancelling",
    );
    // An objective's run counts its delivered phases, and says stopping.
    const building = state({
      phase: "Implementation",
      items: [
        { stage: "succeeded" },
        { stage: "succeeded" },
        { stage: "review" },
        { stage: "pending" },
      ],
    });
    expect(runIndicator(building, 1, { stopping: false })).toBe(
      "⠙ orca run 2/4",
    );
    expect(runIndicator(building, 0, { stopping: true })).toBe(
      "■ orca stopping",
    );
    expect(
      runIndicator(state({ ...building, cancellation: "cancelling" }), 0, {
        stopping: false,
      }),
    ).toBe("■ orca stopping");
  });
});
