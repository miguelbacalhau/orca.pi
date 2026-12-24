import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExecutionScope,
  withExecutionScope,
} from "../../../src/core/execution/api.ts";
import {
  type RecordingSummary,
  readRecording,
} from "../../../src/core/subagents/recording.ts";
import {
  runSubagent,
  type SpawnedChild,
} from "../../../src/core/subagents/runner.ts";
import {
  currentSpawnScope,
  withSpawnScope,
} from "../../../src/core/subagents/scope.ts";
import type {
  AgentDefinition,
  SpawnScope,
  SubagentHandle,
} from "../../../src/core/subagents/types.ts";

/** A child that never does anything; enough for the runner to build a handle. */
class IdleChild implements SpawnedChild {
  pid: number | undefined = 99;
  killed = false;
  /** The gate's lifeline: the runner writes its permit here. */
  stdin = { write: () => true, end: () => {}, destroy: () => {}, on: () => {} };
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  private readonly events = new EventEmitter();

  on(event: string, listener: (...args: never[]) => void): unknown {
    this.events.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }

  close(code: number | null): void {
    this.events.emit("close", code);
  }
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-scope-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const definition: AgentDefinition = {
  name: "scoped-agent",
  description: "Runs inside a scope",
  systemPrompt: "",
};

function readSidecar(handle: { sessionFile: string }): RecordingSummary {
  const summary = readRecording(handle.sessionFile);
  if (summary === undefined) throw new Error("not a recording");
  return summary;
}

interface Seen {
  handle: SubagentHandle;
  definition: AgentDefinition;
}

function scope(seen: Seen[], phase = "Review"): SpawnScope {
  return {
    runId: "run-1",
    phase,
    onSpawn: (handle, agent) => {
      seen.push({ handle, definition: agent });
    },
  };
}

describe("withSpawnScope", () => {
  it("makes the scope current for the function, nesting inner over outer", () => {
    const outer = scope([], "Outer");
    const inner = scope([], "Inner");

    expect(currentSpawnScope()).toBeUndefined();
    const result = withSpawnScope(outer, () => {
      expect(currentSpawnScope()).toBe(outer);
      withSpawnScope(inner, () => {
        expect(currentSpawnScope()).toBe(inner);
      });
      expect(currentSpawnScope()).toBe(outer);
      return 42;
    });
    expect(result).toBe(42);
    expect(currentSpawnScope()).toBeUndefined();
  });
});

describe("runSubagent inside a spawn scope", () => {
  it("stamps the recording and calls onSpawn synchronously inside a scope, and neither outside", () => {
    const seen: Seen[] = [];
    const parentCwd = makeTempDir();
    const child = new IdleChild();

    const handle = withSpawnScope(scope(seen), () =>
      runSubagent(
        { definition, opts: { prompt: "go" }, parentCwd, logRoot: parentCwd },
        { spawn: () => child },
      ),
    );

    expect(seen).toHaveLength(1);
    expect(seen[0]?.handle).toBe(handle);
    expect(seen[0]?.definition).toBe(definition);
    expect(readSidecar(handle).workflow).toEqual({
      runId: "run-1",
      phase: "Review",
    });
    child.close(0);

    const outsideChild = new IdleChild();
    const outside = runSubagent(
      { definition, opts: { prompt: "go" }, parentCwd, logRoot: parentCwd },
      { spawn: () => outsideChild },
    );
    expect(readSidecar(outside)).not.toHaveProperty("workflow");
    expect(seen).toHaveLength(1);
    outsideChild.close(0);
  });

  it("leaves a spawn that is its session's alone to no scope around the call", () => {
    const seen: Seen[] = [];
    const parentCwd = makeTempDir();
    const child = new IdleChild();
    const owner = new ExecutionScope();

    const handle = withExecutionScope(owner, () =>
      withSpawnScope(scope(seen), () =>
        runSubagent(
          {
            definition,
            opts: { prompt: "go", unowned: true },
            parentCwd,
            logRoot: parentCwd,
          },
          { spawn: () => child },
        ),
      ),
    );

    expect(seen).toEqual([]);
    expect(readSidecar(handle)).not.toHaveProperty("workflow");
    // Its step's end is not its own: nothing of the scope stops it.
    owner.cancel();
    expect(child.killed).toBe(false);
    child.close(0);
  });

  it("attributes a spawn made from a callback deep inside the scope", async () => {
    const seen: Seen[] = [];
    const parentCwd = makeTempDir();
    const children: IdleChild[] = [];

    await withSpawnScope(scope(seen, "Fan-out"), async () => {
      await Promise.all(
        ["a", "b"].map(async (item) => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          const child = new IdleChild();
          children.push(child);
          runSubagent(
            {
              definition,
              opts: { prompt: item },
              parentCwd,
              logRoot: parentCwd,
            },
            { spawn: () => child },
          );
        }),
      );
    });

    expect(seen).toHaveLength(2);
    for (const { handle } of seen) {
      expect(readSidecar(handle).workflow).toEqual({
        runId: "run-1",
        phase: "Fan-out",
      });
    }
    for (const child of children) child.close(0);
  });

  it("still calls onSpawn for a spawn that fails synchronously", async () => {
    const seen: Seen[] = [];
    const parentCwd = makeTempDir();

    const handle = withSpawnScope(scope(seen), () =>
      runSubagent(
        { definition, opts: { prompt: "go" }, parentCwd, logRoot: parentCwd },
        {
          spawn: () => {
            throw new Error("ENOENT");
          },
        },
      ),
    );

    expect(seen.map((s) => s.handle)).toEqual([handle]);
    expect((await handle.wait()).status).toBe("failed");
    expect(readSidecar(handle).workflow).toEqual({
      runId: "run-1",
      phase: "Review",
    });
  });
});
