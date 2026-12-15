import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readRecordings, spawnAgent } from "../../../src/core/subagents/api.ts";
import { batch } from "../../../src/core/workflow/batch.ts";
import {
  declarePhase,
  defineWorkflow,
  GateFailed,
  implementPhase,
} from "../../../src/core/workflow/contracts.ts";
import {
  PHASE_ALREADY_OPEN,
  runWorkflow,
} from "../../../src/core/workflow/runner.ts";
import { readJournal } from "../../../src/core/workflow/store.ts";
import type {
  JournalEvent,
  WorkflowMetadata,
} from "../../../src/core/workflow/types.ts";

/**
 * Every child the subagents runner spawns during this file, so a phase can
 * call the real `spawnAgent` and the test drives the "child" by hand. No
 * real pi process is ever started.
 */
const spawnedChildren = vi.hoisted(() => [] as FakeChild[]);

class FakeChild {
  pid: number | undefined = undefined;
  killed = false;
  stdin = { write: () => true, end: () => {}, destroy: () => {}, on: () => {} };
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  signals: string[] = [];
  private readonly events = new EventEmitter();

  on(event: string, listener: (...args: unknown[]) => void): this {
    this.events.on(event, listener);
    return this;
  }

  kill(signal?: string): boolean {
    this.signals.push(signal ?? "SIGTERM");
    this.killed = true;
    // A real child exits after SIGTERM; emit close on the next tick like one.
    setTimeout(() => this.events.emit("close", null), 0);
    return true;
  }

  finish(text: string): void {
    const line = JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text }] },
    });
    this.stdout.emit("data", Buffer.from(`${line}\n`, "utf8"));
    this.events.emit("close", 0);
  }
}

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: () => {
      const child = new FakeChild();
      spawnedChildren.push(child);
      return child;
    },
  };
});

vi.mock("../../../src/core/execution/process.ts", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../src/core/execution/process.ts")
    >();
  return {
    ...actual,
    scopedExec:
      () =>
      async (command: string, args: string[], options?: { cwd?: string }) => {
        currentExecCalls.push({ command, args, cwd: options?.cwd });
        return { stdout: "ok\n", stderr: "", code: 0, killed: false };
      },
    assertProcessGroupStopped: async () => {},
  };
});
let currentExecCalls: Harness["execCalls"] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-runner-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  spawnedChildren.length = 0;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface Harness {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  cwd: string;
  execCalls: Array<{ command: string; args: string[]; cwd?: string }>;
}

function harness(): Harness {
  const cwd = makeTempDir();
  const execCalls: Harness["execCalls"] = [];
  currentExecCalls = execCalls;
  const pi = {
    exec: async (
      command: string,
      args: string[],
      options?: { cwd?: string },
    ) => {
      execCalls.push({ command, args, cwd: options?.cwd });
      return { stdout: "ok\n", stderr: "", code: 0, killed: false };
    },
  } as unknown as ExtensionAPI;
  // `ui` throws on any access: the runner must never print, notify, or set
  // anything itself. A workflow's surface belongs to the code that starts it.
  const ui = new Proxy(
    {},
    {
      get(_target, property) {
        throw new Error(
          `runner touched ctx.ui.${String(property)}; it must stay silent`,
        );
      },
    },
  );
  const ctx = { cwd, model: undefined, ui } as unknown as ExtensionContext;
  return { pi, ctx, cwd, execCalls };
}

function readSidecar(file: string): WorkflowMetadata {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function types(events: JournalEvent[]): string[] {
  return events.map((event) => event.type);
}

/** The promise's value if it has already settled, otherwise `"pending"`. */
function raceSettled(promise: Promise<unknown>): Promise<unknown> {
  return Promise.race([promise, Promise.resolve("pending")]);
}

const scope = declarePhase(
  "Scope",
  Type.Object({ base: Type.String() }),
  Type.Object({ files: Type.Array(Type.String()) }),
);
const review = declarePhase(
  "Review",
  Type.Object({ files: Type.Array(Type.String()) }),
  Type.Object({ findings: Type.Array(Type.String()) }),
);
const undeclared = declarePhase("Undeclared", Type.Object({}), Type.Object({}));

const scopeImpl = implementPhase(scope, async (p, { base }) => {
  const result = await p.exec.exec("git", ["diff", "--name-only", base], {
    cwd: p.cwd,
    signal: p.signal,
  });
  p.log(`scoped against ${base}`);
  return { files: result.stdout.trim().split("\n") };
});
const reviewImpl = implementPhase(review, async (_p, { files }) => ({
  findings: files.map((file) => `reviewed ${file}`),
}));

const argsSchema = Type.Object({ base: Type.String() });

describe("runWorkflow", () => {
  it("runs phases in order, validates at every boundary, and journals the run", async () => {
    const h = harness();
    const definition = defineWorkflow({
      name: "review",
      description: "Review changed files",
      args: argsSchema,
      result: review.output,
      phases: [scope, review],
      async run(wf, args) {
        wf.log("starting");
        const scoped = await wf.phase(scopeImpl, args);
        await wf.gate("always", async () => ({ ok: true }));
        return wf.phase(reviewImpl, scoped);
      },
    });

    const run = runWorkflow({ cwd: h.ctx.cwd }, definition, { base: "main" });

    expect(run.id).toMatch(/^\d{8}-\d{6}-review-[0-9a-f]{6}$/);
    expect(run.journalFile).toBe(
      path.join(h.cwd, ".pi", "workflows", `${run.id}.jsonl`),
    );
    expect(run.metadataFile).toBe(
      path.join(h.cwd, ".pi", "workflows", `${run.id}.json`),
    );
    expect(readSidecar(run.metadataFile)).toMatchObject({
      id: run.id,
      name: "review",
      cwd: h.cwd,
      status: "running",
      phases: ["Scope", "Review"],
    });

    const result = await run.wait();

    expect(result).toEqual({
      status: "completed",
      value: { findings: ["reviewed ok"] },
    });
    expect(h.execCalls).toEqual([
      { command: "git", args: ["diff", "--name-only", "main"], cwd: h.cwd },
    ]);

    const events = readJournal(run.journalFile);
    expect(types(events)).toEqual([
      "run_start",
      "log",
      "phase_start",
      "log",
      "phase_end",
      "gate",
      "phase_start",
      "phase_end",
      "run_end",
    ]);
    expect(events[0]).toMatchObject({
      name: "review",
      args: { base: "main" },
      phases: ["Scope", "Review"],
    });
    expect(events[1]).toMatchObject({ message: "starting" });
    expect(events[1]).not.toHaveProperty("phase");
    expect(events[3]).toMatchObject({
      phase: "Scope",
      message: "scoped against main",
    });
    expect(events[4]).toMatchObject({
      title: "Scope",
      status: "completed",
      output: { files: ["ok"] },
    });
    expect(events[5]).toEqual({
      type: "gate",
      at: expect.any(String),
      name: "always",
      ok: true,
    });
    expect(events[8]).toMatchObject({
      status: "completed",
      value: { findings: ["reviewed ok"] },
    });
    expect(readSidecar(run.metadataFile)).toMatchObject({
      status: "completed",
      endedAt: expect.any(String),
    });
    expect(readSidecar(run.metadataFile)).not.toHaveProperty("phase");
  });

  it("uses opts.cwd for the run but keeps the record under ctx.cwd", async () => {
    const h = harness();
    const other = makeTempDir();
    const definition = defineWorkflow({
      name: "elsewhere",
      description: "",
      args: Type.Object({}),
      result: Type.Object({ cwd: Type.String() }),
      phases: [scope],
      async run(wf) {
        await wf.phase(scopeImpl, { base: "x" });
        return { cwd: wf.cwd };
      },
    });

    const run = runWorkflow({ cwd: h.ctx.cwd }, definition, {}, { cwd: other });

    expect(await run.wait()).toEqual({
      status: "completed",
      value: { cwd: other },
    });
    expect(h.execCalls[0]?.cwd).toBe(other);
    expect(run.journalFile.startsWith(path.join(h.cwd, ".pi"))).toBe(true);
    expect(readSidecar(run.metadataFile).cwd).toBe(other);
  });

  it.each([
    {
      boundary: "args",
      error: /^args of workflow "review" does not conform to schema: \/base: /,
      phase: undefined,
      make: (body: () => void) => ({
        definition: defineWorkflow({
          name: "review",
          description: "",
          args: argsSchema,
          result: Type.Object({}),
          phases: [],
          async run() {
            body();
            return {};
          },
        }),
        args: { base: 5 } as unknown as { base: string },
      }),
    },
    {
      boundary: "phase output",
      error:
        /^output of phase "Scope" does not conform to schema: \/files\/0: /,
      phase: "Scope",
      make: () => ({
        definition: defineWorkflow({
          name: "review",
          description: "",
          args: Type.Object({}),
          result: Type.Object({}),
          phases: [scope],
          async run(wf) {
            await wf.phase(
              implementPhase(
                scope,
                async () =>
                  ({ files: [1, 2] }) as unknown as { files: string[] },
              ),
              { base: "main" },
            );
            return {};
          },
        }),
        args: {},
      }),
    },
    {
      // Input is checked before the phase opens, so the failure names the
      // phase in its message but was not thrown from inside it.
      boundary: "phase input",
      error: /^input of phase "Review" does not conform/,
      phase: undefined,
      make: () => ({
        definition: defineWorkflow({
          name: "bad-input",
          description: "",
          args: Type.Object({}),
          result: Type.Object({}),
          phases: [review],
          async run(wf) {
            await wf.phase(reviewImpl, {
              files: "not-a-list",
            } as unknown as { files: string[] });
            return {};
          },
        }),
        args: {},
      }),
    },
    {
      boundary: "workflow result",
      error:
        /^result of workflow "bad-result" does not conform to schema: \/n: /,
      phase: undefined,
      make: () => ({
        definition: defineWorkflow({
          name: "bad-result",
          description: "",
          args: Type.Object({}),
          result: Type.Object({ n: Type.Number() }),
          phases: [],
          async run() {
            return { n: "one" } as unknown as { n: number };
          },
        }),
        args: {},
      }),
    },
  ])(
    "fails the run on a non-conforming $boundary",
    async ({ boundary, error, phase, make }) => {
      const h = harness();
      let ran = false;
      const { definition, args } = make(() => {
        ran = true;
      });

      const run = runWorkflow(
        { cwd: h.ctx.cwd },
        definition as Parameters<typeof runWorkflow>[1],
        args,
      );

      expect(await run.wait()).toEqual({
        status: "failed",
        error: expect.stringMatching(error),
        ...(phase === undefined ? {} : { phase }),
      });
      expect(readSidecar(run.metadataFile).status).toBe("failed");
      if (boundary === "args") {
        expect(ran).toBe(false);
        expect(types(readJournal(run.journalFile))).toEqual([
          "run_start",
          "run_end",
        ]);
      }
    },
  );

  it("rejects a second phase while one is open, and an undeclared phase", async () => {
    const h = harness();
    const seen: string[] = [];
    const definition = defineWorkflow({
      name: "review",
      description: "",
      args: Type.Object({}),
      result: Type.Object({}),
      phases: [scope],
      async run(wf) {
        const first = wf.phase(scopeImpl, { base: "main" });
        await expect(wf.phase(scopeImpl, { base: "main" })).rejects.toThrow(
          PHASE_ALREADY_OPEN,
        );
        await first;
        seen.push("first done");
        await expect(
          wf.phase(
            implementPhase(undeclared, async () => ({})),
            {},
          ),
        ).rejects.toThrow(
          'phase "Undeclared" is not declared in workflow "review"',
        );
        return {};
      },
    });

    expect(
      await runWorkflow({ cwd: h.ctx.cwd }, definition, {}).wait(),
    ).toEqual({
      status: "completed",
      value: {},
    });
    expect(seen).toEqual(["first done"]);
  });

  it("settles failed with the open phase when a phase body throws", async () => {
    const h = harness();
    const exploding = implementPhase(scope, async () => {
      throw new Error("kaboom");
    });
    const definition = defineWorkflow({
      name: "review",
      description: "",
      args: Type.Object({}),
      result: Type.Object({}),
      phases: [scope],
      async run(wf) {
        await wf.phase(exploding, { base: "main" });
        return {};
      },
    });

    const run = runWorkflow({ cwd: h.ctx.cwd }, definition, {});
    const result = await run.wait();

    expect(result).toEqual({
      status: "failed",
      error: "kaboom",
      phase: "Scope",
    });
    const events = readJournal(run.journalFile);
    expect(types(events)).toEqual([
      "run_start",
      "phase_start",
      "phase_end",
      "run_end",
    ]);
    expect(events[2]).toMatchObject({
      title: "Scope",
      status: "failed",
      error: "kaboom",
    });
    expect(readSidecar(run.metadataFile)).toMatchObject({
      status: "failed",
      phase: "Scope",
    });
  });

  it("attributes an error thrown between phases to no phase, even after a caught phase failure", async () => {
    const h = harness();
    const exploding = implementPhase(scope, async () => {
      throw new Error("phase error");
    });
    const definition = defineWorkflow({
      name: "review",
      description: "",
      args: Type.Object({}),
      result: Type.Object({}),
      phases: [scope],
      async run(wf) {
        await wf.phase(exploding, { base: "main" }).catch(() => undefined);
        throw new Error("between phases");
      },
    });

    expect(
      await runWorkflow({ cwd: h.ctx.cwd }, definition, {}).wait(),
    ).toEqual({
      status: "failed",
      error: "between phases",
    });
  });

  it("gate: a failing check throws GateFailed and fails the run unless caught", async () => {
    const h = harness();
    const failing = defineWorkflow({
      name: "gated",
      description: "",
      args: Type.Object({}),
      result: Type.Object({}),
      phases: [],
      async run(wf) {
        await wf.gate("typecheck", async () => ({
          ok: false,
          detail: "TS2322",
        }));
        return {};
      },
    });
    const catching = defineWorkflow({
      name: "gated",
      description: "",
      args: Type.Object({}),
      result: Type.Object({ retried: Type.Boolean() }),
      phases: [],
      async run(wf) {
        try {
          await wf.gate("typecheck", async () => ({
            ok: false,
            detail: "TS2322",
          }));
        } catch (error) {
          if (!(error instanceof GateFailed)) throw error;
          expect(error.gate).toBe("typecheck");
          return { retried: true };
        }
        return { retried: false };
      },
    });

    const failed = runWorkflow({ cwd: h.ctx.cwd }, failing, {});
    expect(await failed.wait()).toEqual({
      status: "failed",
      error: 'gate "typecheck" failed: TS2322',
    });
    const gateEvent = readJournal(failed.journalFile)[1];
    expect(gateEvent).toEqual({
      type: "gate",
      at: expect.any(String),
      name: "typecheck",
      ok: false,
      detail: "TS2322",
    });

    expect(await runWorkflow({ cwd: h.ctx.cwd }, catching, {}).wait()).toEqual({
      status: "completed",
      value: { retried: true },
    });
  });

  it("kill() settles aborted, aborts the signal, and later phases refuse to start", async () => {
    const h = harness();
    let signalSeen: AbortSignal | undefined;
    let afterKill: unknown;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = implementPhase(scope, async (p) => {
      signalSeen = p.signal;
      await released;
      return { files: [] };
    });
    const definition = defineWorkflow({
      name: "review",
      description: "",
      args: Type.Object({}),
      result: Type.Object({}),
      phases: [scope, review],
      async run(wf) {
        const scoped = await wf.phase(waiting, { base: "main" });
        afterKill = await wf.phase(reviewImpl, scoped).catch((e) => e);
        return {};
      },
    });

    const run = runWorkflow({ cwd: h.ctx.cwd }, definition, {});
    await vi.waitFor(() => expect(signalSeen).toBeDefined());
    expect(await raceSettled(run.wait())).toBe("pending");
    run.kill();
    run.kill(); // idempotent

    expect(await run.wait()).toEqual({ status: "aborted", phase: "Scope" });
    expect(signalSeen?.aborted).toBe(true);
    expect(readSidecar(run.metadataFile)).toMatchObject({
      status: "aborted",
      phase: "Scope",
    });
    const events = readJournal(run.journalFile);
    expect(types(events)).toEqual([
      "run_start",
      "phase_start",
      "phase_end",
      "run_end",
    ]);
    expect(events[2]).toMatchObject({ title: "Scope", status: "aborted" });

    // The body runs on: its next phase call is refused, and nothing it does
    // afterwards reaches the journal or the result (first transition wins).
    release();
    await vi.waitFor(() => expect(afterKill).toBeInstanceOf(DOMException));
    expect((afterKill as DOMException).name).toBe("AbortError");
    expect(types(readJournal(run.journalFile))).toHaveLength(4);
    expect(await run.wait()).toEqual({ status: "aborted", phase: "Scope" });
  });

  it("journals every spawnAgent inside a phase and kills them on kill()", async () => {
    const h = harness();
    const agent = {
      name: "reviewer",
      description: "Reviews one file",
      systemPrompt: "",
    };
    const logRoot = path.join(h.ctx.cwd, "logs");
    const spawning = implementPhase(review, async (p, { files }) => {
      const settled = await batch(
        files,
        { concurrency: 2, signal: p.signal },
        async (file) => {
          const result = await spawnAgent({ cwd: p.cwd, logRoot }, agent, {
            prompt: `review ${file}`,
            cwd: p.cwd,
          }).wait();
          return result.status;
        },
      );
      return {
        findings: settled.map((s) =>
          s.status === "fulfilled" ? s.value : "rejected",
        ),
      };
    });
    const definition = defineWorkflow({
      name: "review",
      description: "",
      args: Type.Object({}),
      result: review.output,
      phases: [review],
      async run(wf) {
        // A spawn outside any phase is the run's own, and journaled as
        // such, from inside a checkpointed step as a stage agent's is.
        await wf.step(
          {
            id: "outside",
            version: 1,
            input: Type.Null(),
            output: Type.Null(),
            metadata: Type.Object({}),
            recovery: { kind: "reuse" as const },
          },
          null,
          async () => {
            spawnAgent({ cwd: wf.cwd, logRoot }, agent, {
              prompt: "outside any phase",
            });
            return null;
          },
        );
        return wf.phase(spawning, { files: ["a.ts", "b.ts", "c.ts"] });
      },
    });

    const run = runWorkflow({ cwd: h.ctx.cwd }, definition, {});
    // The step owns its child and waits for it.
    await vi.waitFor(() => expect(spawnedChildren).toHaveLength(1));
    spawnedChildren[0]?.finish("done");
    await vi.waitFor(() => expect(spawnedChildren).toHaveLength(3));

    // The run's own, then two in flight (the batch's concurrency): each
    // attributed and journaled as a reference to its session, no path.
    expect(spawnedChildren).toHaveLength(3);
    const agentEvents = readJournal(run.journalFile).flatMap((event) =>
      event.type === "agent" ? [event] : [],
    );
    expect(agentEvents).toHaveLength(3);
    expect(agentEvents[0]).toEqual({
      type: "agent",
      at: expect.any(String),
      phase: "workflow",
      name: "reviewer",
      sessionId: expect.stringMatching(/-reviewer-/),
    });
    expect(agentEvents[1]).toEqual({
      type: "agent",
      at: expect.any(String),
      phase: "Review",
      name: "reviewer",
      sessionId: expect.stringMatching(/-reviewer-/),
    });
    const [recording] = readRecordings(logRoot, [
      agentEvents[1]?.sessionId ?? "",
    ]);
    expect(recording?.workflow).toEqual({ runId: run.id, phase: "Review" });

    // Let the first phase child finish: the batch starts the third.
    spawnedChildren[1]?.finish("done");
    await vi.waitFor(() => expect(spawnedChildren).toHaveLength(4));

    run.kill();

    expect(await run.wait()).toEqual({ status: "aborted", phase: "Review" });
    expect(spawnedChildren.map((child) => child.signals)).toEqual([
      [],
      [],
      ["SIGTERM"],
      ["SIGTERM"],
    ]);
    await run.drain();
  });

  it("completes a phase whose spawned agents all finish", async () => {
    const h = harness();
    const agent = { name: "worker", description: "", systemPrompt: "" };
    const spawning = implementPhase(review, async (p, { files }) => {
      const handle = spawnAgent(
        { cwd: p.cwd, logRoot: path.join(p.cwd, "logs") },
        agent,
        {
          prompt: files.join(" "),
        },
      );
      const result = await handle.wait();
      return { findings: [result.output] };
    });
    const definition = defineWorkflow({
      name: "review",
      description: "",
      args: Type.Object({}),
      result: review.output,
      phases: [review],
      async run(wf) {
        return wf.phase(spawning, { files: ["a.ts"] });
      },
    });

    const run = runWorkflow({ cwd: h.ctx.cwd }, definition, {});
    await vi.waitFor(() => expect(spawnedChildren).toHaveLength(1));
    spawnedChildren[0]?.finish("looks fine");

    expect(await run.wait()).toEqual({
      status: "completed",
      value: { findings: ["looks fine"] },
    });
    expect(types(readJournal(run.journalFile))).toEqual([
      "run_start",
      "phase_start",
      "agent",
      "phase_end",
      "run_end",
    ]);
  });
});

describe("explicit workflow storage and durable launch linkage", () => {
  it("links allocation and lineage before body effects and keeps journals outside cwd", async () => {
    const h = harness();
    const storageRoot = makeTempDir();
    const order: string[] = [];
    const definition = defineWorkflow({
      name: "storage",
      description: "test",
      args: Type.Null(),
      result: Type.Null(),
      phases: [],
      run: async () => {
        order.push("effect");
        return null;
      },
    });
    const handle = runWorkflow({ cwd: h.ctx.cwd }, definition, null, {
      storageRoot,
      onAllocated: (paths) => {
        expect(path.dirname(paths.journalFile)).toBe(storageRoot);
        order.push("allocated");
      },
      onLineage: (lineage) => {
        expect(fs.existsSync(path.join(lineage.directory, "owner"))).toBe(
          false,
        );
        order.push("lineage");
      },
    });
    expect(order).toEqual(["allocated", "lineage"]);
    expect(await handle.wait()).toMatchObject({ status: "completed" });
    await handle.drain();
    expect(order).toEqual(["allocated", "lineage", "effect"]);
    expect(fs.existsSync(path.join(h.cwd, ".pi"))).toBe(false);
  });
  it("cannot execute when launch registration fails", async () => {
    const h = harness();
    const effect = vi.fn();
    const definition = defineWorkflow({
      name: "storage-failure",
      description: "test",
      args: Type.Null(),
      result: Type.Null(),
      phases: [],
      run: async () => {
        effect();
        return null;
      },
    });
    expect(() =>
      runWorkflow({ cwd: h.ctx.cwd }, definition, null, {
        storageRoot: makeTempDir(),
        onAllocated: () => {
          throw new Error("link failure");
        },
      }),
    ).toThrow("link failure");
    await Promise.resolve();
    expect(effect).not.toHaveBeenCalled();
  });
});
