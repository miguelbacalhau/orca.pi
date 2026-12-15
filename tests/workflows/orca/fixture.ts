import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { afterAll, vi } from "vitest";
import {
  type BriefContent,
  type RunOptions,
  type Spec,
  stages,
} from "../../../src/workflows/orca/contracts.ts";
import type { AgentRequest } from "../../../src/workflows/orca/stage-runner.ts";
import { repository } from "../../../src/workflows/orca/store.ts";
import {
  type BareRepo,
  createBareRepo,
  exec,
  git,
} from "../../core/worktree/fixture.ts";

/** Objective brief for prompt examples. */
export const content: BriefContent = {
  title: "Two files",
  outcome: "Deliver two independent files",
  requirements: [
    { id: "R1", text: "Deliver a.txt" },
    { id: "R2", text: "Deliver b.txt" },
  ],
  nonGoals: ["No UI"],
  direction: ["Write each file's own name into it"],
  inputs: [],
  outputs: ["a.txt", "b.txt"],
  constraints: ["Write nothing outside a.txt and b.txt"],
};

/**
 * Answers an approval. Without a modal editor its pick falls back to pi's
 * selector, so `choose` gets the title and the labels offered; an abort
 * resolves it undefined. Accepts — the first label — by default.
 */
export function answer(
  choose: (
    title: string,
    labels: string[],
  ) => string | undefined | Promise<string | undefined> = (_title, labels) =>
    labels[0],
): ExtensionContext["ui"]["select"] {
  return (title, labels, options) =>
    new Promise((resolve) => {
      options?.signal?.addEventListener("abort", () => resolve(undefined), {
        once: true,
      });
      Promise.resolve(choose(title, labels)).then(resolve);
    });
}

/** Declines an approval: its last label. */
export const decline = answer((_title, labels) => labels.at(-1));

/** Exercise an actual custom component; callers control the human response. */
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
      stages.map((stage) => [
        stage,
        { harness: "pi", model: "fake/model", thinking: "off" },
      ]),
    ) as RunOptions["models"],
    agentAttempts: 2,
    checks: [command],
    finalChecks: [],
    environmentPolicy: "No setup outputs or credentials",
  };
}
/** A contract's authored part: everything but its outcome, inputs and outputs. */
export type SpecDraft = Omit<Spec, "outcome" | "inputs" | "outputs">;
/** A contract's body, citing the brief's C1 and D1, with items W1 and W2. */
export function spec(): SpecDraft {
  return {
    requirements: ["1", "2"].map((n) => ({
      id: `S${n}`,
      briefIds: [`R${n}`],
      text: content.requirements[Number(n) - 1].text,
      acceptanceIds: [`A${n}`],
    })),
    constraints: [
      { briefIds: ["C1"], text: "W1 writes only a.txt and W2 only b.txt" },
    ],
    direction: [{ briefIds: ["D1"], text: "Each file holds its own name" }],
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
/** `spec()` with the fixture brief's outcome, inputs and outputs: a whole contract. */
export function contract(): Spec {
  return {
    outcome: content.outcome,
    inputs: [...content.inputs],
    outputs: [...content.outputs],
    ...spec(),
  };
}
/**
 * One bare repository per test file, built on first use and copied for each
 * test: building it costs a couple of dozen git spawns, copying it none. Git
 * records worktree links as absolute paths, so the copy rewrites them.
 */
let template: BareRepo | undefined;
// Imported while its test file is collected, so this joins that file's hooks.
afterAll(() => {
  template?.cleanup();
  template = undefined;
});
function templateRepo(): BareRepo {
  if (template) return template;
  const bare = createBareRepo();
  git(bare.commonDir, "config", "user.name", "Test");
  git(bare.commonDir, "config", "user.email", "test@example.com");
  git(bare.commonDir, "config", "commit.gpgSign", "false");
  // No detached background maintenance racing a test's cleanup.
  git(bare.commonDir, "config", "gc.auto", "0");
  git(bare.commonDir, "config", "maintenance.auto", "false");
  template = bare;
  return bare;
}
function copyRepo(): BareRepo {
  const source = templateRepo();
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-wt-")),
  );
  fs.cpSync(source.root, root, { recursive: true });
  const relocate = (file: string) =>
    fs.writeFileSync(
      file,
      fs.readFileSync(file, "utf8").replaceAll(source.root, root),
    );
  const commonDir = path.join(root, ".bare");
  for (const name of fs.readdirSync(path.join(commonDir, "worktrees"))) {
    relocate(path.join(commonDir, "worktrees", name, "gitdir"));
    relocate(path.join(root, name, ".git"));
  }
  return {
    root,
    commonDir,
    main: path.join(root, "main"),
    feature: path.join(root, "feature"),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
/** The manifests of every run whose records read, as the listing returns them. */
/** A bare repository copy, a session context and a recording `pi`. */
async function base() {
  const bare = copyRepo();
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
      select: answer(),
      getToolsExpanded: () => false,
      setToolsExpanded() {},
      input: async () => "",
    },
  } as unknown as ExtensionContext;
  // Notices are recorded, so a test can read what the transcript was told.
  const appendEntry = vi.fn<ExtensionAPI["appendEntry"]>();
  const pi = { ...exec, appendEntry } as unknown as ExtensionAPI & {
    appendEntry: typeof appendEntry;
  };
  return { bare, repo, pi, ctx };
}
export const fixture = base;
export function contextOf(request: AgentRequest) {
  return JSON.parse(JSON.stringify(request.context ?? null));
}
