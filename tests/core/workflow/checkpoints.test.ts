import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionScope } from "../../../src/core/execution/api.ts";
import { journalCheckpointStore } from "../../../src/core/workflow/checkpoint-store.ts";
import {
  type Checkpoint,
  createStepRunner,
} from "../../../src/core/workflow/checkpoints.ts";
import { runWorkflow } from "../../../src/core/workflow/runner.ts";
import { readJournal } from "../../../src/core/workflow/store.ts";
import type { WorkflowContext } from "../../../src/core/workflow/types.ts";

const dirs: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-checkpoint-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});
const definition = {
  id: "item/build",
  version: 1,
  input: Type.Object({ n: Type.Number() }),
  output: Type.Number(),
  metadata: Type.Object({ operation: Type.String() }),
  recovery: { kind: "reuse" as const },
};
function harness(records: Checkpoint[] = []) {
  const scope = new ExecutionScope();
  return {
    scope,
    records,
    step: createStepRunner(scope, {
      read: () => records,
      write: (value) => {
        records.push(value);
      },
    }),
  };
}

describe("checkpointed steps", () => {
  it("validates, persists intent, reuses results and rejects changed input/version", async () => {
    const first = harness();
    const run = vi.fn(async (step) => {
      step.intent({ operation: "op1" });
      return 3;
    });
    expect(await first.step(definition, { n: 2 }, run)).toBe(3);
    const next = harness(first.records);
    expect(await next.step(definition, { n: 2 }, run)).toBe(3);
    expect(run).toHaveBeenCalledTimes(1);
    await expect(
      next.step({ ...definition, version: 2 }, { n: 2 }, run),
    ).rejects.toThrow("mismatch");
    await expect(next.step(definition, { n: 4 }, run)).rejects.toThrow(
      "mismatch",
    );
    expect(first.records[1]?.metadata).toEqual({ operation: "op1" });
  });
  it.each(["started", "failed", "cancelled"] as const)(
    "requires reconciliation of %s attempts and gives it the metadata",
    async (status) => {
      const saved: Checkpoint = {
        id: definition.id,
        version: 1,
        input: { n: 2 },
        attempt: 1,
        status,
        metadata: { operation: "external-commit" },
      };
      const { step } = harness([saved]);
      const run = vi.fn();
      await expect(step(definition, { n: 2 }, run)).rejects.toThrow(
        "manual recovery",
      );
      expect(
        await step(
          {
            ...definition,
            recovery: {
              kind: "reconcile",
              async reconcile(_context, _input, prior) {
                expect(prior.metadata).toEqual(saved.metadata);
                return { action: "completed", value: 9 };
              },
            },
          },
          { n: 2 },
          run,
        ),
      ).toBe(9);
      expect(run).not.toHaveBeenCalled();
    },
  );
  it("bounds explicit restarts and revalidates completed external results", async () => {
    const { step } = harness();
    await step(definition, { n: 2 }, async () => 1);
    const contract = {
      ...definition,
      recovery: {
        kind: "reconcile" as const,
        reconcile: async () => ({ action: "restart" as const }),
      },
    };
    await expect(step(contract, { n: 2 }, async () => 2)).rejects.toThrow(
      "attempt limit",
    );
    expect(
      await step({ ...contract, maxAttempts: 2 }, { n: 2 }, async () => 2),
    ).toBe(2);
    await expect(
      step({ ...contract, maxAttempts: 2 }, { n: 2 }, async () => 3),
    ).rejects.toThrow("attempt limit");
  });
  it("rejects duplicate concurrent IDs while allowing distinct steps", async () => {
    const { step } = harness();
    let finish = () => {};
    const pending = step(
      definition,
      { n: 1 },
      () =>
        new Promise<number>((resolve) => {
          finish = () => resolve(1);
        }),
    );
    await Promise.resolve();
    await expect(step(definition, { n: 1 }, async () => 2)).rejects.toThrow(
      "already running",
    );
    expect(
      await step({ ...definition, id: "other" }, { n: 1 }, async () => 4),
    ).toBe(4);
    finish();
    expect(await pending).toBe(1);
  });
  it("fails closed on intent persistence failure", async () => {
    const scope = new ExecutionScope();
    const effect = vi.fn();
    const step = createStepRunner(scope, {
      read: () => [],
      write(record) {
        if (record.metadata) throw new Error("disk full");
      },
    });
    await expect(
      step(definition, { n: 1 }, async (context) => {
        context.intent({ operation: "op" });
        effect();
        return 1;
      }),
    ).rejects.toThrow("disk full");
    expect(effect).not.toHaveBeenCalled();
  });
  it("separates a torn tail from corrupt complete records and validates saved schemas", async () => {
    const file = path.join(temp(), "journal.jsonl");
    const record = {
      id: definition.id,
      version: 1,
      input: { n: 1 },
      attempt: 1,
      status: "completed",
      output: 8,
    } as Checkpoint;
    fs.writeFileSync(file, `${JSON.stringify(record)}\n{"id":`);
    const store = journalCheckpointStore(file);
    const step = createStepRunner(new ExecutionScope(), store);
    expect(await step(definition, { n: 1 }, async () => 0)).toBe(8);
    // Reading leaves the tail; the next write keeps it aside and cuts it off.
    expect(fs.readFileSync(file, "utf8").endsWith('{"id":')).toBe(true);
    store.write({ ...record, id: "other" });
    expect(store.read()).toEqual([record, { ...record, id: "other" }]);
    const kept = fs
      .readdirSync(path.dirname(file))
      .filter((name) => name !== "journal.jsonl");
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/^journal\.jsonl\.torn-/);
    fs.writeFileSync(file, "bad\n");
    expect(() => store.read()).toThrow("corrupt journal");
    expect(() => harness([{} as Checkpoint])).toThrow("malformed");
    const corrupt = harness([
      { ...record, status: "completed", output: "wrong" },
    ]);
    await expect(
      corrupt.step(definition, { n: 1 }, async () => 0),
    ).rejects.toThrow("persisted output");
  });
});

describe("workflow lineage", () => {
  function setup(run: (wf: WorkflowContext) => Promise<object>) {
    const cwd = temp();
    return {
      pi: {} as ExtensionAPI,
      ctx: { cwd } as ExtensionContext,
      definition: {
        name: "test",
        description: "",
        args: Type.Object({}),
        result: Type.Object({}),
        phases: [],
        run,
      },
    };
  }
  it("cancels before body/gate startup", async () => {
    const body = vi.fn(async () => ({}));
    const h = setup(body);
    const handle = runWorkflow(h.pi, h.ctx, h.definition, {});
    handle.kill();
    expect((await handle.wait()).status).toBe("aborted");
    await handle.drain();
    expect(body).not.toHaveBeenCalled();
  });
  it("repeated resumptions, including an old journal, retain latest completed evidence", async () => {
    const calls = vi.fn(async () => 1);
    const h = setup(async (wf) => {
      await wf.step(definition, { n: 1 }, calls);
      return {};
    });
    const first = runWorkflow(h.pi, h.ctx, h.definition, {});
    await first.wait();
    await first.drain();
    const second = runWorkflow(
      h.pi,
      h.ctx,
      h.definition,
      {},
      { previousJournal: first.journalFile },
    );
    await second.wait();
    await second.drain();
    const third = runWorkflow(
      h.pi,
      h.ctx,
      h.definition,
      {},
      { previousJournal: first.journalFile },
    );
    expect((await third.wait()).status).toBe("completed");
    await third.drain();
    expect(calls).toHaveBeenCalledOnce();
    expect(readJournal(third.journalFile)[0]).toMatchObject({
      lineage: (readJournal(first.journalFile)[0] as { lineage: unknown })
        .lineage,
    });
  });
  it("keeps ownership until cancelled callbacks drain and prevents terminal step success", async () => {
    let finish = () => {};
    let started = () => {};
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const h = setup(async (wf) => {
      await wf.step(definition, { n: 1 }, async () => {
        started();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return 1;
      });
      return {};
    });
    const first = runWorkflow(h.pi, h.ctx, h.definition, {});
    await ready;
    first.kill();
    await first.wait();
    const competing = runWorkflow(
      h.pi,
      h.ctx,
      h.definition,
      {},
      { previousJournal: first.journalFile },
    );
    expect(await competing.wait()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("is held"),
    });
    await competing.drain();
    finish();
    await first.drain();
    expect(readJournal(first.journalFile).at(-1)?.type).toBe("run_end");
    expect(
      readJournal(first.journalFile).filter(
        (event) =>
          event.type === "checkpoint" &&
          event.checkpoint.status === "completed",
      ),
    ).toHaveLength(0);
    const resumed = runWorkflow(
      h.pi,
      h.ctx,
      h.definition,
      {},
      { previousJournal: first.journalFile },
    );
    expect(await resumed.wait()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("manual recovery"),
    });
    await resumed.drain();
  });
});

it("closed phase scopes reject later step calls", async () => {
  const cwd = temp();
  let late: (() => Promise<unknown>) | undefined;
  const contract = {
    title: "phase",
    input: Type.Object({}),
    output: Type.Object({}),
  };
  const handle = runWorkflow(
    {} as ExtensionAPI,
    { cwd } as ExtensionContext,
    {
      name: "late",
      description: "",
      args: Type.Object({}),
      result: Type.Object({}),
      phases: [contract],
      async run(wf) {
        await wf.phase(
          {
            contract,
            async run(p) {
              late = async () => p.step(definition, { n: 1 }, async () => 1);
              return {};
            },
          },
          {},
        );
        await expect(late?.()).rejects.toThrow("closed");
        return {};
      },
    },
    {},
  );
  expect((await handle.wait()).status).toBe("completed");
  await handle.drain();
});

it("a checkpoint write failure stops sibling steps from using a possibly truncated ledger", async () => {
  const scope = new ExecutionScope();
  const effect = vi.fn(async () => 1);
  const store = {
    read: () => [],
    write: vi.fn(() => {
      throw new Error("partial append");
    }),
  };
  const step = createStepRunner(scope, store);
  await expect(step(definition, { n: 1 }, effect)).rejects.toThrow(
    "partial append",
  );
  await expect(
    step({ ...definition, id: "sibling" }, { n: 1 }, effect),
  ).rejects.toThrow();
  expect(effect).not.toHaveBeenCalled();
  expect(store.write).toHaveBeenCalledOnce();
});
