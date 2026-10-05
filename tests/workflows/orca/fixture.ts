import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { Static, TSchema } from "typebox";
import { afterAll, vi } from "vitest";
import {
  type BriefContent,
  bindSpec,
  briefCitations,
  type RunOptions,
  type Spec,
  type SpecDraft,
  stages,
} from "../../../src/workflows/orca/contracts.ts";
import { worktreeName } from "../../../src/workflows/orca/runtime.ts";
import type {
  AgentRequest,
  StageRunner,
} from "../../../src/workflows/orca/stage-runner.ts";
import {
  briefDigest,
  event,
  events,
  launchPreparation,
  type Repository,
  repository,
  runEntries,
  savePreparation,
} from "../../../src/workflows/orca/store.ts";
import {
  type BareRepo,
  createBareRepo,
  exec,
  git,
} from "../../core/worktree/fixture.ts";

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
  doubtRule: "prefer-smaller-scope",
  checkpoint: "straight-through",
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
/** What the spec stage returns: the draft, citing the brief's C1 and D1. */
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
/**
 * `spec()` with one item per entry of `dependencies`: W1 owns a.txt, W2
 * b.txt, W3 c.txt and so on, each depending on the IDs its entry lists and
 * implementing S1 or S2 in turn.
 */
export function breakdown(dependencies: string[][]): SpecDraft {
  const draft = spec();
  draft.items = dependencies.map((ids, index) => {
    const name = String.fromCharCode(97 + index);
    return {
      id: `W${index + 1}`,
      title: `Create ${name}`,
      dependencies: ids,
      files: [`${name}.txt`],
      requirements: [`S${(index % 2) + 1}`],
      acceptance: [
        {
          id: `A${index + 1}`,
          command: "test",
          args: ["-f", `${name}.txt`],
          timeout: 10000,
        },
      ],
      integrationChecks: ["project"],
    };
  });
  return draft;
}
/** The items delivered so far, in delivery order, each with its accepted commit. */
export function deliveries(directory: string): Map<string, string> {
  return new Map(
    events(directory)
      .filter((e) => e.type === "delivered")
      .map((e) => {
        const delivery = e.data as {
          item: string;
          receipt: { acceptedCommit: string };
        };
        return [delivery.item, delivery.receipt.acceptedCommit];
      }),
  );
}
/** The contract the controller binds from `spec()` and the fixture brief. */
export function contract(): Spec {
  return bindSpec(spec(), content);
}
/** Every brief ID spec review covers: requirements, constraints, direction. */
export function coveredIds(brief: BriefContent = content): string[] {
  const citations = briefCitations(brief);
  return [
    ...brief.requirements.map((r) => r.id),
    ...citations.constraints.map((c) => c.id),
    ...citations.direction.map((d) => d.id),
  ];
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
export function healthyRuns(repo: Repository) {
  return runEntries(repo).flatMap((entry) =>
    entry.kind === "run" ? [entry.manifest] : [],
  );
}
export async function fixture(
  briefContent = structuredClone(content),
  runOptions = options(),
) {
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
  const preparation = savePreparation(repo, briefContent);
  const manifest = launchPreparation(
    repo,
    preparation.id,
    briefDigest(preparation),
    runOptions,
    git(bare.main, "rev-parse", "HEAD"),
  );
  const brief = manifest.brief;
  return { bare, repo, pi, ctx, brief, manifest };
}
/**
 * The structured context a stage request was composed from, as its journal
 * holds it: a JSON copy, so tests read it however the prompt was written.
 */
export function contextOf(request: AgentRequest) {
  return JSON.parse(JSON.stringify(request.context ?? null));
}
export function fakeAgent(
  contract = spec(),
  hook?: (request: AgentRequest) => Promise<unknown | undefined>,
): StageRunner {
  return async <T extends TSchema>(
    request: AgentRequest<T>,
  ): Promise<Static<T>> => {
    const context = contextOf(request);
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
    else if (request.stage === "reconcile" && context.plans)
      value = { clean: true, issues: [] };
    else if (request.stage === "reconcile")
      value = {
        coverage: coveredIds().map((id) => ({
          briefId: id,
          preserved: true,
          evidence: `${id} preserved`,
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
        ...(request.stage === "repair" ? { declines: [] } : {}),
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

/**
 * Creates the run's base worktree and records it as retained, the way a run
 * does, without telling any session: what another process's run looks like.
 */
export function retainBaseWorktree(
  f: Awaited<ReturnType<typeof fixture>>,
): string {
  const cwd = path.join(f.bare.root, worktreeName(f.manifest, "base"));
  git(
    f.bare.commonDir,
    "worktree",
    "add",
    "--detach",
    cwd,
    f.manifest.baseCommit,
  );
  event(f.manifest.directory, "retained-worktree", {
    key: "base",
    cwd,
    commit: f.manifest.baseCommit,
    branch: null,
  });
  return cwd;
}
