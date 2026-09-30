import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnershipUnavailable } from "../../../src/core/execution/api.ts";
import {
  fileIntegrationStore,
  type IntegrationOptions,
  type IntegrationRecord,
  type IntegrationStore,
  integrate,
} from "../../../src/core/integration/api.ts";
import { commitFile, createBareRepo, git } from "../worktree/fixture.ts";

const repos: ReturnType<typeof createBareRepo>[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.cleanup();
});
function harness() {
  const repo = createBareRepo();
  repos.push(repo);
  git(repo.commonDir, "branch", "integration", "main");
  const run = vi.fn(async () => ({ ok: true }));
  const file = path.join(repo.root, "integration.jsonl");
  const store = fileIntegrationStore(file);
  const options: IntegrationOptions = {
    operationId: "op1",
    cwd: repo.main,
    targetAccess: "exclusive-unoccupied",
    targetRef: "refs/heads/integration",
    source: git(repo.feature, "rev-parse", "HEAD"),
    checks: [{ id: "test", version: 1, input: {}, run }],
    store,
  };
  return {
    repo,
    run,
    store,
    options,
    file,
    target: () => git(repo.commonDir, "rev-parse", options.targetRef),
  };
}

describe("verified integration", { timeout: 15000 }, () => {
  it("publishes the exact checked commit, persists receipt, cleans up, and reuses it", async () => {
    const h = harness();
    const original = h.target();
    let checked: string | undefined;
    h.options.checks = [
      {
        id: "tree",
        version: 1,
        input: {},
        run: async ({ cwd }) => {
          checked = git(cwd, "rev-parse", "HEAD");
          expect(fs.readFileSync(path.join(cwd, "feature.txt"), "utf8")).toBe(
            "feature\n",
          );
          return { ok: true };
        },
      },
    ];
    const result = await integrate(h.options);
    expect(result.status).toBe("integrated");
    if (result.status !== "integrated") throw new Error(JSON.stringify(result));
    expect(result.receipt).toMatchObject({
      originalTarget: original,
      acceptedCommit: checked,
      source: h.options.source,
    });
    expect(h.target()).toBe(checked);
    expect(result.cleanup.ok).toBe(true);
    expect(
      fs.existsSync((h.store.read() as IntegrationRecord).candidatePath),
    ).toBe(false);
    expect((await integrate(h.options)).status).toBe("integrated");
  });
  it("handles an up-to-date source as a verified no-op", async () => {
    const h = harness();
    h.options.source = h.target();
    const before = h.target();
    expect((await integrate(h.options)).status).toBe("integrated");
    expect(h.target()).toBe(before);
  });
  it("returns structured conflicts without changing target", async () => {
    const h = harness();
    commitFile(h.repo.main, "README.md", "target\n");
    commitFile(h.repo.feature, "README.md", "source\n");
    git(
      h.repo.commonDir,
      "update-ref",
      h.options.targetRef,
      git(h.repo.main, "rev-parse", "HEAD"),
    );
    h.options.source = git(h.repo.feature, "rev-parse", "HEAD");
    const before = h.target();
    expect(await integrate(h.options)).toMatchObject({
      status: "conflict",
      conflicts: ["README.md"],
    });
    expect(h.target()).toBe(before);
    expect(h.run).not.toHaveBeenCalled();
  });
  it("failed verification never changes the target and preserves the candidate", async () => {
    const h = harness();
    h.run.mockResolvedValue({ ok: false });
    const before = h.target();
    const result = await integrate(h.options);
    expect(result.status).toBe("checks-failed");
    expect(h.target()).toBe(before);
    expect(
      fs.existsSync((h.store.read() as IntegrationRecord).candidatePath),
    ).toBe(true);
  });
  describe("an interrupted preparation", () => {
    it.each([
      "a candidate worktree and ref",
      "neither",
      "only the ref",
    ] as const)(
      "is discarded and prepared again with %s left",
      async (left) => {
        const h = harness();
        h.run.mockRejectedValueOnce(new Error("crash"));
        await expect(integrate(h.options)).rejects.toThrow("crash");
        const saved = h.store.read() as IntegrationRecord;
        expect(saved.phase).toBe("preparing");
        expect(fs.existsSync(saved.candidatePath)).toBe(true);
        if (left !== "a candidate worktree and ref")
          git(
            h.repo.main,
            "worktree",
            "remove",
            "--force",
            saved.candidatePath,
          );
        if (left === "neither")
          git(h.repo.main, "update-ref", "-d", saved.candidateRef);
        const result = await integrate(h.options);
        expect(result.status).toBe("integrated");
        if (result.status === "integrated")
          expect(h.target()).toBe(result.receipt.acceptedCommit);
        expect(h.run).toHaveBeenCalledTimes(2);
      },
    );
    it("is prepared again after a cancellation", async () => {
      const h = harness();
      const controller = new AbortController();
      h.run.mockImplementationOnce(async () => {
        controller.abort(new Error("cancelled"));
        throw new Error("cancelled");
      });
      await expect(
        integrate({ ...h.options, signal: controller.signal }),
      ).rejects.toThrow("cancelled");
      expect((await integrate(h.options)).status).toBe("integrated");
      expect(h.run).toHaveBeenCalledTimes(2);
    });
    it("runs failed checks again on a continue", async () => {
      const h = harness();
      h.run.mockResolvedValueOnce({ ok: false });
      expect((await integrate(h.options)).status).toBe("checks-failed");
      expect((await integrate(h.options)).status).toBe("integrated");
      expect(h.run).toHaveBeenCalledTimes(2);
    });
  });
  it.each(["file", "index", "commit", "hidden-file"])(
    "rejects a check that changes the candidate %s",
    async (change) => {
      const h = harness();
      const before = h.target();
      h.options.checks = [
        {
          id: "mutator",
          version: 1,
          input: {},
          run: async ({ cwd }) => {
            fs.writeFileSync(path.join(cwd, "feature.txt"), "changed");
            if (change === "hidden-file")
              git(cwd, "update-index", "--assume-unchanged", "feature.txt");
            if (change === "index") git(cwd, "add", "-A");
            if (change === "commit") commitFile(cwd, "extra", "extra");
            return { ok: true };
          },
        },
      ];
      expect((await integrate(h.options)).status).toBe("manual-recovery");
      expect(h.target()).toBe(before);
    },
  );
  it.each(["prepared", "before-cas"] as const)(
    "reports target movement at %s without replacing the competing commit",
    async (point) => {
      const h = harness();
      const competing = commitFile(
        h.repo.main,
        `competing-${point}`,
        "competing",
      );
      h.options.onProgress = async (at) => {
        if (at === point)
          git(h.repo.commonDir, "update-ref", h.options.targetRef, competing);
      };
      expect((await integrate(h.options)).status).toBe("stale-target");
      expect(h.target()).toBe(competing);
    },
  );
  it("refuses dirty checked-out targets before mutation and preserves branch/index/files", async () => {
    const h = harness();
    h.options.targetRef = "refs/heads/main";
    fs.writeFileSync(path.join(h.repo.main, "README.md"), "user change");
    git(h.repo.main, "add", "README.md");
    const index = git(h.repo.main, "write-tree");
    const before = h.target();
    expect((await integrate(h.options)).status).toBe("unsupported-target");
    expect(git(h.repo.main, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(git(h.repo.main, "write-tree")).toBe(index);
    expect(fs.readFileSync(path.join(h.repo.main, "README.md"), "utf8")).toBe(
      "user change",
    );
    expect(h.target()).toBe(before);
    expect(h.store.read()).toBeUndefined();
  });
  it("refuses a branch becoming checked out during publication without touching user changes", async () => {
    const h = harness();
    const before = h.target();
    h.options.onProgress = async (point) => {
      if (point === "intent") {
        git(h.repo.main, "switch", "-q", "integration");
        fs.writeFileSync(path.join(h.repo.main, "README.md"), "user change");
      }
    };
    expect((await integrate(h.options)).status).toBe("manual-recovery");
    expect(h.target()).toBe(before);
    expect(fs.readFileSync(path.join(h.repo.main, "README.md"), "utf8")).toBe(
      "user change",
    );
  });
  it("fails before target mutation if publication intent cannot be persisted", async () => {
    const h = harness();
    const before = h.target();
    const store = h.store;
    h.options.store = {
      read: store.read,
      write(record) {
        if (record.phase === "intent") throw new Error("disk full");
        store.write(record);
      },
    };
    await expect(integrate(h.options)).rejects.toThrow("disk full");
    expect(h.target()).toBe(before);
    expect((store.read() as IntegrationRecord).phase).toBe("prepared");
  });
  // before-cas resumes exactly as intent does (intent recorded, target at
  // expected), and an after-cas interruption leaves the state the missing-
  // receipt test below produces (intent recorded, target at the candidate).
  it.each(["prepared", "intent", "receipt"] as const)(
    "reconciles an interruption at %s without repeating checks",
    async (point) => {
      const h = harness();
      h.options.onProgress = async (at) => {
        if (at === point) throw new Error("interrupted");
      };
      await expect(integrate(h.options)).rejects.toThrow("interrupted");
      const saved = h.store.read() as IntegrationRecord;
      expect(fs.existsSync(saved.candidatePath)).toBe(true);
      expect(git(h.repo.commonDir, "rev-parse", saved.candidateRef)).toBe(
        saved.candidate,
      );
      h.options.onProgress = undefined;
      expect((await integrate(h.options)).status).toBe("integrated");
      expect(h.run).toHaveBeenCalledOnce();
      expect(h.target()).toBe(saved.candidate);
    },
  );
  it("reconstructs a missing receipt when progress persistence failed after CAS", async () => {
    const h = harness();
    const store = h.store;
    h.options.store = {
      read: store.read,
      write(record) {
        if (record.phase === "published") throw new Error("lost receipt");
        store.write(record);
      },
    };
    await expect(integrate(h.options)).rejects.toThrow("lost receipt");
    const saved = store.read() as IntegrationRecord;
    expect(saved.phase).toBe("intent");
    expect(h.target()).toBe(saved.candidate);
    h.options.store = store;
    expect((await integrate(h.options)).status).toBe("integrated");
    expect(h.run).toHaveBeenCalledOnce();
  });
  it("does not retry or roll back a published commit that subsequently moved", async () => {
    const h = harness();
    h.options.onProgress = async (at) => {
      if (at === "after-cas") throw new Error("interrupt");
    };
    await expect(integrate(h.options)).rejects.toThrow("interrupt");
    const advanced = commitFile(h.repo.main, "advanced", "advanced");
    git(h.repo.commonDir, "update-ref", h.options.targetRef, advanced);
    h.options.onProgress = undefined;
    expect((await integrate(h.options)).status).toBe("manual-recovery");
    expect(h.target()).toBe(advanced);
    expect(h.run).toHaveBeenCalledOnce();
  });
  it("reads a torn journal as its last complete record and publishes from it", async () => {
    const h = harness();
    h.options.onProgress = async (at) => {
      if (at === "intent") throw new Error("interrupt");
    };
    await expect(integrate(h.options)).rejects.toThrow("interrupt");
    // The crash tore the next append.
    fs.appendFileSync(h.file, '{"operationId":"op1","phase":"pub');
    expect((h.store.read() as IntegrationRecord).phase).toBe("intent");
    h.options.onProgress = undefined;
    const result = await integrate(h.options);
    expect(result.status).toBe("integrated");
    expect(h.run).toHaveBeenCalledOnce();
    expect((h.store.read() as IntegrationRecord).phase).toBe("published");
  });
  it("serializes concurrent publishers by repository and full target ref", async () => {
    const h = harness();
    let reached = () => {};
    let release = () => {};
    const ready = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.options.onProgress = async (at) => {
      if (at === "before-cas") {
        reached();
        await pause;
      }
    };
    const first = integrate(h.options);
    try {
      await Promise.race([
        ready,
        first.then(() => {
          throw new Error("publisher stopped before barrier");
        }),
      ]);
      await expect(
        integrate({
          ...h.options,
          operationId: "op2",
          store: fileIntegrationStore(path.join(h.repo.root, "other.jsonl")),
          onProgress: undefined,
        }),
      ).rejects.toThrow(OwnershipUnavailable);
    } finally {
      release();
      await first;
    }
    expect((await first).status).toBe("integrated");
  }, 15000);
  it("reports cleanup failure separately after successful publication", async () => {
    const h = harness();
    h.options.onProgress = async (at) => {
      if (at === "receipt")
        fs.writeFileSync(
          path.join(
            (h.store.read() as IntegrationRecord).candidatePath,
            "user-file",
          ),
          "keep",
        );
    };
    const result = await integrate(h.options);
    expect(result).toMatchObject({
      status: "integrated",
      cleanup: { ok: false },
    });
    if (result.status === "integrated")
      expect(h.target()).toBe(result.receipt.acceptedCommit);
    expect(
      fs.existsSync(
        path.join(
          (h.store.read() as IntegrationRecord).candidatePath,
          "user-file",
        ),
      ),
    ).toBe(true);
  });
  it("rejects malformed evidence and incompatible check versions", async () => {
    const h = harness();
    const broken: IntegrationStore = {
      read: () => ({ bad: true }),
      write() {},
    };
    await expect(integrate({ ...h.options, store: broken })).rejects.toThrow(
      "malformed",
    );
    h.options.onProgress = async () => {
      throw new Error("interrupt");
    };
    await expect(integrate(h.options)).rejects.toThrow("interrupt");
    h.options.checks = [{ id: "test", version: 2, input: {}, run: h.run }];
    await expect(integrate(h.options)).rejects.toThrow("mismatch");
  });
  // Crash takeover itself is covered in tests/core/execution; after-cas is the
  // harder state: published, receipt missing, owner dead.
  it("holds a crashed publisher's locks until their beat is old, then completes its receipt", async () => {
    const point = "after-cas";
    const h = harness();
    const api = path.resolve("src/core/integration/api.ts");
    const code = `import { integrate, fileIntegrationStore } from ${JSON.stringify(api)};
      await integrate({ operationId: 'op1', cwd: ${JSON.stringify(h.repo.main)}, targetAccess: 'exclusive-unoccupied', targetRef: 'refs/heads/integration', source: ${JSON.stringify(h.options.source)}, checks: [{ id: 'test', version: 1, input: {}, run: async () => ({ ok: true }) }], store: fileIntegrationStore(${JSON.stringify(h.file)}), onProgress: async (at) => { if (at === ${JSON.stringify(point)}) process.kill(process.pid, 'SIGKILL'); } });`;
    const child = spawn("bun", ["-e", code], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const exit = await new Promise<{
      code: number | null;
      signal: string | null;
    }>((resolve) =>
      child.on("close", (code, signal) => resolve({ code, signal })),
    );
    // stderr only explains an unexpected exit; a runtime warning is no failure.
    expect(exit.signal, stderr).toBe("SIGKILL");
    const saved = h.store.read() as IntegrationRecord;
    expect(saved.phase).toBe("intent");
    expect(h.target()).toBe(saved.candidate);
    await expect(integrate(h.options)).rejects.toThrow(OwnershipUnavailable);
    // The dead owner's beat ages past the stale threshold.
    const root = path.join(h.repo.commonDir, "orca-integration");
    const old = new Date(Date.now() - 20_000);
    for (const name of fs.readdirSync(root).filter((n) => n.endsWith(".lock")))
      fs.utimesSync(path.join(root, name, "owner.json"), old, old);
    const result = await integrate(h.options);
    expect(result.status).toBe("integrated");
    if (result.status === "integrated")
      expect(result.receipt.acceptedCommit).toBe(saved.candidate);
    expect(h.run).not.toHaveBeenCalled();
  });
});
