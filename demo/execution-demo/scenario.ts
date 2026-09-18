import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  fileIntegrationStore,
  type IntegrationOptions,
  integrate,
} from "../../src/core/integration/api.ts";
import { runGraph } from "../../src/core/scheduler/api.ts";
import {
  defineWorkflow,
  runWorkflow,
  type WorkflowHandle,
} from "../../src/core/workflow/api.ts";

/** Deterministic scratch-repository walkthrough; no model calls or project mutations. */
export async function runExecutionDemo(pi: ExtensionAPI): Promise<{
  reusedSteps: number;
  verificationRuns: number;
  reconciledPublication: boolean;
  rejectedTargetUnchanged: boolean;
}> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-execution-demo-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const handles: WorkflowHandle<unknown>[] = [];
  try {
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Execution demo");
    git("config", "user.email", "demo@localhost");
    git("config", "commit.gpgSign", "false");
    fs.writeFileSync(path.join(root, "base.txt"), "base\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("branch", "accepted");
    git("branch", "rejected");
    git("switch", "-qc", "source");
    fs.writeFileSync(path.join(root, "feature.txt"), "feature\n");
    git("add", ".");
    git("commit", "-qm", "feature");
    const source = git("rev-parse", "HEAD");
    let builds = 0;
    let checks = 0;
    let interrupt = true;
    let reconciled = false;
    const store = fileIntegrationStore(path.join(root, "publication.jsonl"));
    const integration: IntegrationOptions = {
      operationId: "demo-accepted",
      cwd: root,
      targetAccess: "exclusive-unoccupied",
      targetRef: "refs/heads/accepted",
      source,
      store,
      checks: [
        {
          id: "content",
          version: 1,
          input: { file: "feature.txt" },
          run: async ({ cwd }) => {
            checks++;
            return {
              ok:
                fs.readFileSync(path.join(cwd, "feature.txt"), "utf8") ===
                "feature\n",
            };
          },
        },
      ],
      onProgress: async (point) => {
        if (point === "after-cas" && interrupt) {
          interrupt = false;
          throw new Error("injected interruption after ref publication");
        }
      },
    };
    const publication = async () => {
      const result = await integrate(integration);
      if (result.status !== "integrated")
        throw new Error(`integration: ${result.status}`);
      return result.receipt.acceptedCommit;
    };
    const workflow = defineWorkflow({
      name: "execution-demo",
      description: "Checkpoint and publication recovery",
      args: Type.Object({}),
      result: Type.Object({}),
      phases: [],
      async run(wf) {
        const outcomes = await runGraph({
          nodes: [
            { id: "build" },
            { id: "publish", dependencies: ["build"] },
            { id: "rejected", dependencies: ["build"] },
          ],
          concurrency: 2,
          signal: wf.signal,
          run: async (node) => {
            if (node.id === "build")
              return wf.step(
                {
                  id: "build",
                  version: 1,
                  input: Type.String(),
                  output: Type.String(),
                  recovery: { kind: "reuse" },
                },
                source,
                async () => {
                  builds++;
                  return "built";
                },
              );
            if (node.id === "publish")
              return wf.step(
                {
                  id: "publish",
                  version: 1,
                  input: Type.String(),
                  output: Type.String(),
                  metadata: Type.Object({ operationId: Type.String() }),
                  recovery: {
                    kind: "reconcile",
                    reconcile: async (_context, _input, checkpoint) => {
                      if (checkpoint.metadata === undefined)
                        return {
                          action: "manual",
                          reason: "missing publication identity",
                        };
                      const value = await publication();
                      reconciled = true;
                      return { action: "completed", value };
                    },
                  },
                },
                source,
                async (step) => {
                  step.intent({ operationId: integration.operationId });
                  return publication();
                },
              );
            return wf.step(
              {
                id: "rejected",
                version: 1,
                input: Type.String(),
                output: Type.String(),
                recovery: { kind: "reuse" },
              },
              source,
              async () => {
                const result = await integrate({
                  ...integration,
                  operationId: "demo-rejected",
                  targetAccess: "exclusive-unoccupied",
                  targetRef: "refs/heads/rejected",
                  store: fileIntegrationStore(
                    path.join(root, "rejected.jsonl"),
                  ),
                  checks: [
                    {
                      id: "reject",
                      version: 1,
                      input: {},
                      run: async () => ({ ok: false }),
                    },
                  ],
                  onProgress: undefined,
                });
                if (result.status !== "checks-failed")
                  throw new Error("expected failed verification");
                return "rejected safely";
              },
            );
          },
        });
        if (
          [...outcomes.values()].some(
            (outcome) => outcome.status !== "succeeded",
          )
        )
          throw new Error("interrupted graph");
        return {};
      },
    });
    const ctx = { cwd: root } as ExtensionContext;
    const first = runWorkflow(pi, ctx, workflow, {});
    handles.push(first);
    const firstResult = await first.wait();
    await first.drain();
    if (firstResult.status !== "failed")
      throw new Error("expected injected interruption");
    const second = runWorkflow(
      pi,
      ctx,
      workflow,
      {},
      { previousJournal: first.journalFile },
    );
    handles.push(second);
    const secondResult = await second.wait();
    await second.drain();
    if (secondResult.status !== "completed")
      throw new Error(JSON.stringify(secondResult));
    return {
      reusedSteps: builds === 1 ? 2 : 0,
      verificationRuns: checks,
      reconciledPublication:
        reconciled && git("rev-parse", "refs/heads/accepted") !== base,
      rejectedTargetUnchanged: git("rev-parse", "refs/heads/rejected") === base,
    };
  } finally {
    for (const handle of handles) {
      handle.kill();
      await handle.drain();
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}
