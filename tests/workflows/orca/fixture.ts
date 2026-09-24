import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { Static, TSchema } from "typebox";
import {
  type BriefContent,
  type RunOptions,
  type Spec,
  stages,
} from "../../../src/workflows/orca/contracts.ts";
import type {
  AgentRequest,
  StageRunner,
} from "../../../src/workflows/orca/stage-runner.ts";
import {
  approveBrief,
  briefDigest,
  repository,
  reserveRun,
  saveDraft,
} from "../../../src/workflows/orca/store.ts";
import { createBareRepo, exec, git } from "../../core/worktree/fixture.ts";

export const content: BriefContent = {
  title: "Two files",
  outcome: "Deliver two independent files",
  requirements: [
    { id: "R1", text: "Deliver a.txt" },
    { id: "R2", text: "Deliver b.txt" },
  ],
  nonGoals: ["No UI"],
  direction: [],
  inputs: [],
  outputs: ["a.txt", "b.txt"],
  constraints: [],
  doubtRule: "prefer-smaller-scope",
  checkpoint: "straight-through",
};

/** Exercise the actual approval component; callers control the human response. */
export function approvalUI(
  onOpen: (component: Component) => void = (component) => {
    component.handleInput?.("\t");
    component.handleInput?.("\r");
  },
): ExtensionContext["ui"]["custom"] {
  return (factory) =>
    new Promise((resolve, reject) => {
      const tui = {
        terminal: { rows: 24 },
        requestRender() {},
      } as unknown as TUI;
      const plain = (text: string) => text;
      const theme = {
        fg: (_color: string, text: string) => text,
        bold: plain,
        italic: plain,
        underline: plain,
        strikethrough: plain,
      } as unknown as Theme;
      Promise.resolve(factory(tui, theme, {} as never, resolve))
        .then((component) => {
          component.render(80);
          onOpen(component);
        })
        .catch(reject);
    });
}
export const command = {
  id: "project",
  command: "git",
  args: ["diff", "--check"],
  timeout: 10000,
};
export function options(): RunOptions {
  return {
    baseRef: "main",
    slug: "two-files",
    models: Object.fromEntries(
      stages.map((stage) => [stage, { model: "fake/model", thinking: "off" }]),
    ) as RunOptions["models"],
    concurrency: 2,
    repairRounds: 2,
    agentAttempts: 2,
    publicationAttempts: 2,
    checks: [command],
    finalChecks: [],
    setup: [],
    cleanup: [],
    environmentPolicy: "No setup outputs or credentials",
  };
}
export function spec(): Spec {
  return {
    requirements: ["1", "2"].map((n) => ({
      id: `S${n}`,
      briefIds: [`R${n}`],
      text: content.requirements[Number(n) - 1].text,
      acceptanceIds: [`A${n}`],
    })),
    nonGoals: ["No UI"],
    assumptions: [],
    interfaces: [],
    risks: [],
    items: ["a", "b"].map((name, i) => ({
      id: `W${i + 1}`,
      title: `Create ${name}`,
      dependencies: [],
      files: [`${name}.txt`],
      requirements: [`S${i + 1}`],
      acceptance: [
        {
          id: `A${i + 1}`,
          command: "test",
          args: ["-f", `${name}.txt`],
          timeout: 10000,
        },
      ],
      integrationChecks: ["project"],
    })),
    finalAcceptance: [
      { id: "final", command: "test", args: ["-f", "b.txt"], timeout: 10000 },
    ],
  };
}
export async function fixture(briefContent = structuredClone(content)) {
  const bare = createBareRepo();
  git(bare.commonDir, "config", "user.name", "Test");
  git(bare.commonDir, "config", "user.email", "test@example.com");
  git(bare.commonDir, "config", "commit.gpgSign", "false");
  const repo = await repository(exec, bare.main);
  const ctx = {
    cwd: bare.main,
    hasUI: true,
    mode: "tui",
    model: { provider: "fake", id: "model" },
    thinkingLevel: "off",
    modelRegistry: {
      getAvailable: () => [
        { provider: "fake", id: "model" },
        { provider: "fake", id: "other" },
      ],
      getApiKeyAndHeaders: async () => ({ ok: true }),
    },
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
      confirm: async () => true,
      custom: approvalUI(),
      input: async () => "",
    },
  } as unknown as ExtensionContext;
  const pi = exec as ExtensionAPI;
  const draft = saveDraft(repo, briefContent);
  const brief = approveBrief(repo, draft.id, briefDigest(draft));
  const manifest = reserveRun(
    repo,
    brief,
    options(),
    git(bare.main, "rev-parse", "HEAD"),
  );
  return { bare, repo, pi, ctx, brief, manifest };
}
export function fakeAgent(
  contract = spec(),
  hook?: (request: AgentRequest) => Promise<unknown | undefined>,
): StageRunner {
  return async <T extends TSchema>(
    request: AgentRequest<T>,
  ): Promise<Static<T>> => {
    const context = JSON.parse(request.prompt).context;
    const override = await hook?.(request);
    if (override !== undefined) return override as Static<T>;
    let value: unknown;
    if (context.instruction?.startsWith("Startup probe")) value = { ok: true };
    else if (request.stage === "spec") value = contract;
    else if (request.stage === "plan")
      value = {
        steps: ["Write the owned file"],
        interfaces: [],
        checks: ["test -f"],
        blockers: [],
      };
    else if (request.stage === "reconcile")
      value = {
        coverage: content.requirements.map((r) => ({
          briefId: r.id,
          preserved: true,
          evidence: r.text,
        })),
        blockers: [],
      };
    else if (request.stage === "implement" || request.stage === "repair") {
      for (const file of context.item.files)
        fs.writeFileSync(
          path.join(request.options.cwd as string, file),
          `${file}\n`,
        );
      value = {
        message: `feat: ${context.item.title}`,
        summary: "Created owned file",
        blockers: [],
      };
    } else if (request.stage === "review") value = { findings: [] };
    else if (request.stage === "verify")
      value = {
        coverage: content.requirements.map((r) => ({
          briefId: r.id,
          met: true,
          evidence: r.text,
        })),
        blockers: [],
      };
    else throw new Error(`Unexpected stage ${request.stage}`);
    return value as Static<T>;
  };
}
