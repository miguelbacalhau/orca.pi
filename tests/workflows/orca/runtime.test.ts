import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { ExecutionScope } from "../../../src/core/execution/api.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  Runtime,
  validateModels,
} from "../../../src/workflows/orca/runtime.ts";
import { AgentOutage } from "../../../src/workflows/orca/stage-runner.ts";
import {
  digest,
  events,
  type Manifest,
} from "../../../src/workflows/orca/store.ts";
import { exec } from "../../core/worktree/fixture.ts";
import {
  fixture,
  type StageScript,
  type StageScriptRequest,
  scriptRunner,
} from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function ctx(available: Array<{ provider: string; id: string }>) {
  return {
    modelRegistry: {
      getAvailable: () => available,
      getApiKeyAndHeaders: async () => ({ ok: true }),
    },
  } as unknown as ExtensionContext;
}

const pinned = (model: string) => ({
  options: {
    models: { implement: { harness: "pi", model, thinking: "high" } },
  },
});

describe("validateModels", () => {
  it("can verify with an offline unused implementation row", async () => {
    const models = {
      ...pinned("missing/offline").options.models,
      verify: { harness: "pi", model: "fake/online", thinking: "high" },
    };
    await expect(
      validateModels(
        ctx([{ provider: "fake", id: "online" }]),
        { options: { models } } as never,
        ["verify"],
      ),
    ).resolves.toBeUndefined();
  });
  it("accepts a model pinned under a renamed provider", async () => {
    await expect(
      validateModels(
        ctx([{ provider: "azure", id: "gpt-5" }]),
        pinned("azure-openai-responses/gpt-5") as never,
      ),
    ).resolves.toBeUndefined();
  });

  it.each([
    ["OAuth refresh failed for azure", true],
    ["No API key for azure", false],
  ])("tells a login out of reach from none: %s", async (error, passes) => {
    const context = ctx([{ provider: "azure", id: "gpt-5" }]);
    context.modelRegistry.getApiKeyAndHeaders = async () => ({
      ...{ ok: false, error },
    });
    const refused = await validateModels(
      context,
      pinned("azure/gpt-5") as never,
    ).catch((e) => e);
    expect(refused.message).toContain("Unavailable pinned implement model");
    expect(refused instanceof AgentOutage).toBe(passes);
  });

  it("rejects a pinned model the registry does not offer", async () => {
    await expect(
      validateModels(
        ctx([{ provider: "azure", id: "gpt-5" }]),
        pinned("openai/gpt-5") as never,
      ),
    ).rejects.toThrow("Unavailable pinned implement model");
  });
});

describe("a baseline comparison", () => {
  /** Compares `current` with what `script` prints at the base, failing. */
  async function compare(
    agent: (request: StageScriptRequest) => unknown,
    script: string,
    detail: string,
    /** What happens in a wait; a comparison stopped there is resumed. */
    paused: (ms: number, stop: () => void) => void = () => {},
  ) {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const { key } = await createObjectiveWorktree(exec, f.repo, {
      ...{ idea: "First thing", base: "main", cwd: f.bare.main },
    });
    const directory = path.join(f.repo.storage, "attempt");
    fs.mkdirSync(directory);
    const runtime = (stop = new AbortController(), { signal } = stop) =>
      new Runtime(
        {
          ...{ scope: new ExecutionScope(signal), signal, exec },
          host: { ctx: f.ctx },
        } as unknown as ConstructorParameters<typeof Runtime>[0],
        {
          ...{ id: "attempt", directory, repository: f.repo.commonDir },
          options: {
            models: {
              "code-review": { harness: "pi", model: "m", thinking: "high" },
            },
          },
        } as unknown as Manifest,
        scriptRunner((async (request: StageScriptRequest) =>
          agent(request)) as unknown as StageScript),
        key,
        async (ms) => {
          paused(ms, () => stop.abort());
          signal.throwIfAborted();
        },
      );
    const command = {
      ...{ id: "suite", command: process.execPath, timeout: 20_000 },
      args: ["-e", `process.exitCode = 1; ${script}`],
    };
    const current = {
      ...{ id: "suite", ok: false, code: 1, killed: false },
      ...{ detail, output: "/out" },
    };
    const match = () =>
      runtime().matchesBase(
        ...([f.repo, key, "main", command, current, "P1"] as const),
      );
    const same = await match().catch((error) => {
      if (error.name !== "AbortError") throw error;
      return match();
    });
    // However it went, no checkout of the base is left.
    const { stdout } = await exec.exec("git", ["worktree", "list"], {
      cwd: f.bare.main,
    });
    expect(stdout).not.toContain("baseline-snapshot");
    expect(fs.readdirSync(f.repo.root).join()).not.toContain("snapshot");
    const file = `comparison-${digest({ base: "main", command, current })}.json`;
    const proof = JSON.parse(
      fs.readFileSync(path.join(directory, "verification", file), "utf8"),
    );
    return { f, same, proof, current, journal: events(directory) };
  }

  it("hands over output too long for the prompt as whole files, which go with the snapshot", async () => {
    const noise = "passed a case\n".repeat(60_000);
    const before = `${noise}✕ saves a draft\n${noise}\n`;
    const detail = `${noise}✕ saves a draft\n${noise}lost: restores a draft\n${noise}\n`;
    expect(before.length).toBeGreaterThan(1024 * 1024);
    let cwd = "";
    let files: string[] = [];
    const { same, proof, current } = await compare(
      (request) => {
        cwd = request.options.cwd as string;
        expect(request.prompt.length).toBeLessThan(250_000);
        const asked = JSON.parse(request.prompt);
        // No excerpt shows a failure nothing marks as one: the file does.
        expect(asked.current.detail).not.toContain("restores a draft");
        expect(asked.instruction).toContain("the file is the evidence");
        files = [asked.original.whole, asked.current.whole];
        for (const file of files)
          expect(path.relative(cwd, file)).toMatch(/^orca-output-/);
        const [base, candidate] = files.map((file) =>
          fs.readFileSync(file, "utf8"),
        );
        expect(base).toBe(before);
        expect(candidate).toBe(detail);
        return { same: base === candidate, reason: "Read both files" };
      },
      // The base's check says whether it could see the candidate's output.
      'const n = "passed a case\\n".repeat(60000); const seen = require("node:fs").readdirSync(".").some((f) => f.startsWith("orca-output")); process.stdout.write(n + (seen ? "SEEN" : "✕ saves a draft") + "\\n" + n);',
      detail,
    );
    expect(same).toBe(false);
    expect(files).toHaveLength(2);
    for (const file of files) expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(cwd)).toBe(false);
    // The evidence, and the key it is found by, are of the whole output alone.
    expect(proof).toMatchObject({ same: false, reason: "Read both files" });
    expect(proof.current).toEqual(current);
    expect(proof.original.detail).toBe(before);
    expect(proof.original).not.toHaveProperty("whole");
  });

  it("waits for a provider out of reach without running the base's check again", async () => {
    let asked = 0;
    const snapshots = new Set<unknown>();
    const waits: number[] = [];
    const { same, journal } = await compare(
      (request) => {
        snapshots.add(request.options.cwd);
        if (++asked < 5) throw new AgentOutage("offline", "certain");
        return { same: true, reason: "One failure" };
      },
      'process.stdout.write("✕ saves a draft\\n");',
      "✕ saves a draft\n",
      (ms) => {
        waits.push(ms / 1000);
      },
    );
    expect(same).toBe(true);
    expect(waits).toEqual([15, 30, 60, 120]);
    expect(snapshots.size).toBe(1);
    expect(journal.filter(({ type }) => type === "outage")).toHaveLength(4);
  });

  it("resumes one stopped in such a wait with the tries it had left", async () => {
    let asked = 0;
    const { same, proof, journal } = await compare(
      () => {
        if (++asked === 2) throw new AgentOutage("offline", "certain");
        throw new Error(`no valid answer ${asked}`);
      },
      'process.stdout.write("✕ saves a draft\\n");',
      "✕ saves a draft\n",
      (_ms, stop) => stop(),
    );
    expect(same).toBe(false);
    expect(asked).toBe(3);
    expect(proof.reason).toContain("no valid answer 3");
    expect(
      journal.filter(({ type }) => type === "comparison-failed"),
    ).toHaveLength(1);
  });

  it("leaves no snapshot when its reviewer cannot start", async () => {
    const { same, proof } = await compare(
      () => {
        throw new Error("spawn failed");
      },
      'process.stdout.write("✕ saves a draft\\n");',
      "✕ saves a draft\n",
    );
    expect(same).toBe(false);
    expect(proof.reason).toBe("Error: spawn failed");
  });

  it("holds when the base's check leaves files in its checkout", async () => {
    const { same } = await compare(
      () => ({ same: true, reason: "One failure" }),
      'require("node:fs").writeFileSync("left.txt", ""); process.stdout.write("✕ saves a draft\\n");',
      "✕ saves a draft\n",
    );
    expect(same).toBe(true);
  });

  it("shows short output in the prompt alone", async () => {
    const { same } = await compare(
      (request) => {
        const { instruction, original, current } = JSON.parse(request.prompt);
        expect(instruction).not.toContain("left out");
        expect(original.detail).toBe(current.detail);
        expect(original).not.toHaveProperty("whole");
        return { same: true, reason: "One failure" };
      },
      'process.stdout.write("✕ saves a draft\\n");',
      "✕ saves a draft\n\n",
    );
    expect(same).toBe(true);
  });
});
