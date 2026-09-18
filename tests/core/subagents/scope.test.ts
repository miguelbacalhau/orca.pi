import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
  AgentMetadata,
  SpawnScope,
  SubagentHandle,
} from "../../../src/core/subagents/types.ts";

/** A child that never does anything; enough for the runner to build a handle. */
class IdleChild implements SpawnedChild {
  pid: number | undefined = 99;
  killed = false;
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

function readSidecar(handle: { metadataFile: string }): AgentMetadata {
  return JSON.parse(fs.readFileSync(handle.metadataFile, "utf8"));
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
  it("makes the scope current for the function and returns its result", () => {
    const seen: Seen[] = [];
    const s = scope(seen);

    expect(currentSpawnScope()).toBeUndefined();
    const result = withSpawnScope(s, () => {
      expect(currentSpawnScope()).toBe(s);
      return 42;
    });
    expect(result).toBe(42);
    expect(currentSpawnScope()).toBeUndefined();
  });

  it("propagates through awaits and callbacks started inside the function", async () => {
    const s = scope([]);

    const seenInside = await withSpawnScope(s, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const fromTimer = await new Promise<SpawnScope | undefined>((resolve) =>
        setTimeout(() => resolve(currentSpawnScope()), 1),
      );
      const fromMap = await Promise.all(
        [1, 2].map(async () => {
          await Promise.resolve();
          return currentSpawnScope();
        }),
      );
      return [currentSpawnScope(), fromTimer, ...fromMap];
    });

    expect(seenInside).toEqual([s, s, s, s]);
    expect(currentSpawnScope()).toBeUndefined();
  });

  it("nests: the inner scope wins while it runs, the outer resumes after", () => {
    const outer = scope([], "Outer");
    const inner = scope([], "Inner");

    withSpawnScope(outer, () => {
      withSpawnScope(inner, () => {
        expect(currentSpawnScope()).toBe(inner);
      });
      expect(currentSpawnScope()).toBe(outer);
    });
  });
});

describe("runSubagent inside a spawn scope", () => {
  it("stamps the sidecar and calls onSpawn synchronously with the handle and definition", () => {
    const seen: Seen[] = [];
    const parentCwd = makeTempDir();
    const child = new IdleChild();

    const handle = withSpawnScope(scope(seen), () =>
      runSubagent(
        { definition, opts: { prompt: "go" }, parentCwd },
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
  });

  it("leaves the sidecar unchanged and calls nobody outside a scope", () => {
    const parentCwd = makeTempDir();
    const child = new IdleChild();

    const handle = runSubagent(
      { definition, opts: { prompt: "go" }, parentCwd },
      { spawn: () => child },
    );

    expect(readSidecar(handle)).not.toHaveProperty("workflow");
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
            { definition, opts: { prompt: item }, parentCwd },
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
        { definition, opts: { prompt: "go" }, parentCwd },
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
