import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalModel,
  defaultChoice,
  defaultRow,
  harnessChoices,
  harnessModels,
  harnessThinking,
  modelChoices,
  resolveRow,
  settingsDirectory,
  spawnChoice,
  thinkingChoices,
} from "../../../src/session/agents/defaults.ts";
import { BARE, SCRIPTED } from "../../core/subagents/fixtures/harnesses.ts";
import { createBareRepo, exec } from "../../core/worktree/fixture.ts";

vi.mock("../../../src/core/subagents/api.ts", async (importOriginal) =>
  (
    await import("../../core/subagents/fixtures/harnesses.ts")
  ).withTestHarnesses(await importOriginal()),
);

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function ctx(
  session: {
    cwd?: string;
    model?: { provider: string; id: string } | null;
    thinking?: string;
  } = {},
): ExtensionContext {
  return {
    cwd: session.cwd ?? "/r/main",
    model:
      session.model === null
        ? undefined
        : (session.model ?? { provider: "fake", id: "model" }),
    thinkingLevel: session.thinking ?? "medium",
    modelRegistry: {
      getAvailable: () => [
        { provider: "fake", id: "model" },
        { provider: "fake", id: "other" },
        { provider: "azure", id: "gpt-5" },
        // Never a pi row's to pin: a pi child has no such provider.
        { provider: "claude-code", id: "claude-opus-5-6" },
      ],
    },
  } as unknown as ExtensionContext;
}

describe("what a row's cells offer", () => {
  it("offers every registered harness and nothing else, with inherit on a stage row", () => {
    expect(harnessChoices(false)).toEqual({
      options: ["pi", "scripted", "bare"],
      default: "pi",
    });
    expect(harnessChoices(true)).toEqual({
      options: ["inherit", "pi", "scripted", "bare"],
      default: "inherit",
    });
  });

  it("offers the models and thinking levels of the row's harness", () => {
    expect(harnessModels(ctx(), "pi")).toEqual([
      "fake/model",
      "fake/other",
      "azure/gpt-5",
    ]);
    expect(harnessModels(ctx(), SCRIPTED)).toEqual(["small", "large"]);
    expect(harnessThinking(SCRIPTED)).toEqual(["off", "low", "high"]);
    expect(thinkingChoices(SCRIPTED, true).options).toEqual([
      "inherit",
      "off",
      "low",
      "high",
    ]);
    expect(thinkingChoices("pi", false).options).toEqual([
      "session",
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
  });

  it("lets only pi take the session's model: another harness's default row offers its own default", () => {
    expect(modelChoices(ctx(), "pi", false)).toMatchObject({
      default: "session",
    });
    expect(modelChoices(ctx(), SCRIPTED, false)).toEqual({
      options: ["default", "small", "large"],
      default: "default",
    });
    expect(modelChoices(ctx(), SCRIPTED, true).options).toEqual([
      "inherit",
      "small",
      "large",
    ]);
  });
});

describe("resolveRow", () => {
  it("resolves settings without harness keys to pi on the default row, and to the default row elsewhere", () => {
    const stored = { "default.model": "fake/other", "review.thinking": "high" };
    const defaults = resolveRow(ctx(), stored, "default");
    expect(defaults).toMatchObject({
      choice: { harness: "pi", model: "fake/other", thinking: "medium" },
      fallbacks: [],
    });
    expect(resolveRow(ctx(), stored, "review", defaults.choice)).toMatchObject({
      choice: { harness: "pi", model: "fake/other", thinking: "high" },
      fallbacks: [],
    });
    // Nothing stored at all: pi on the session's model and thinking level.
    expect(resolveRow(ctx(), {}, "default").choice).toEqual({
      harness: "pi",
      model: "fake/model",
      thinking: "medium",
    });
  });

  it("resolves the harness first, then the model and thinking level that harness offers", () => {
    const stored = {
      "default.model": "fake/other",
      "default.thinking": "high",
      "review.harness": "scripted",
      "review.model": "large",
      "review.thinking": "low",
    };
    const defaults = resolveRow(ctx(), stored, "default").choice;
    expect(resolveRow(ctx(), stored, "review", defaults)).toMatchObject({
      choice: { harness: "scripted", model: "large", thinking: "low" },
      fallbacks: [],
    });
  });

  it("inherits a model only on the default row's harness: another harness runs on its own default", () => {
    const defaults = resolveRow(
      ctx(),
      { "default.model": "fake/other", "default.thinking": "high" },
      "default",
    ).choice;
    // The default row's pi model is not one `scripted` offers.
    expect(
      resolveRow(ctx(), { "verify.harness": "scripted" }, "verify", defaults)
        .choice,
    ).toEqual({ harness: "scripted", model: "small", thinking: "high" });
    // A harness with no default model leaves the row without one, and a
    // thinking level it does not accept is not inherited either.
    expect(
      resolveRow(ctx(), { "verify.harness": "bare" }, "verify", {
        ...defaults,
        thinking: "low",
      }).choice,
    ).toEqual({ harness: "bare", model: null, thinking: null });
    // Back on pi under another default harness: the session's model.
    expect(
      resolveRow(ctx(), { "verify.harness": "pi" }, "verify", {
        harness: SCRIPTED,
        model: "large",
        thinking: "off",
      }).choice,
    ).toEqual({ harness: "pi", model: "fake/model", thinking: "off" });
  });

  it("never gives a harness other than pi the session's model", () => {
    expect(
      resolveRow(
        ctx({ thinking: "high" }),
        { "default.harness": "scripted" },
        "default",
      ).choice,
    ).toEqual({ harness: "scripted", model: "small", thinking: "high" });
    // The session's thinking level is taken only where the harness accepts it.
    expect(
      resolveRow(ctx(), { "default.harness": "scripted" }, "default").choice
        .thinking,
    ).toBeNull();
    expect(
      resolveRow(ctx(), { "default.harness": "bare" }, "default").choice,
    ).toEqual({ harness: "bare", model: null, thinking: null });
  });

  it("names a stored value the row's harness does not offer, and falls back", () => {
    // A pi model left on a row since moved to another harness, `session`
    // on a harness that cannot take it, and a harness no longer registered.
    const stored = {
      "default.harness": "scripted",
      "default.model": "session",
      "default.thinking": "xhigh",
      "review.harness": "gone",
      "review.model": "fake/model",
      "spec.harness": "pi",
      "spec.model": "small",
    };
    const defaults = resolveRow(ctx(), stored, "default");
    expect(defaults).toMatchObject({
      choice: { harness: "scripted", model: "small", thinking: null },
      fallbacks: ["default.model", "default.thinking"],
    });
    expect(resolveRow(ctx(), stored, "review", defaults.choice)).toMatchObject({
      choice: { harness: "scripted", model: "small", thinking: null },
      fallbacks: ["review.harness", "review.model"],
    });
    expect(resolveRow(ctx(), stored, "spec", defaults.choice)).toMatchObject({
      choice: { harness: "pi", model: "fake/model", thinking: null },
      fallbacks: ["spec.model"],
    });
  });

  it("reads a pi model pinned under a renamed provider as the same model, on pi only", () => {
    expect(canonicalModel("azure-openai-responses/gpt-5")).toBe("azure/gpt-5");
    const stored = { "default.model": "azure-openai-responses/gpt-5" };
    expect(resolveRow(ctx(), stored, "default")).toMatchObject({
      choice: { model: "azure/gpt-5" },
      fallbacks: [],
    });
    expect(
      resolveRow(ctx(), { ...stored, "default.harness": "scripted" }, "default")
        .fallbacks,
    ).toEqual(["default.model"]);
  });

  it("yields null when the session has no model or an unsupported thinking level", () => {
    expect(
      resolveRow(ctx({ model: null, thinking: "max" }), {}, "default").choice,
    ).toEqual({ harness: "pi", model: null, thinking: null });
  });

  it("lists no models for an unset cell: the registry is asked only to judge a stored value", () => {
    const blind = { cwd: "/r/main", thinkingLevel: "low" } as ExtensionContext;
    expect(resolveRow(blind, {}, "default").choice).toEqual({
      harness: "pi",
      model: null,
      thinking: "low",
    });
  });

  describe("in a session on the Claude Code provider", () => {
    const claude = () =>
      ctx({ model: { provider: "claude-code", id: "claude-opus-5-6" } });
    const onClaude = { harness: "claude", model: "claude-opus-5-6" };

    it("runs each row that takes the session's model on the claude harness, with that model", () => {
      const stored = { "review.harness": "pi", "spec.thinking": "high" };
      const defaults = resolveRow(claude(), stored, "default");
      expect(defaults).toMatchObject({
        choice: { ...onClaude, thinking: "medium" },
        configured: { harness: "pi" },
      });
      const row = (name: string, parent = defaults.configured) =>
        resolveRow(claude(), stored, name, parent).choice;
      expect(row("implement")).toEqual({ ...onClaude, thinking: "medium" });
      expect(row("spec")).toEqual({ ...onClaude, thinking: "high" });
      // On pi by name, under a default row that is not.
      expect(
        row("review", { harness: SCRIPTED, model: "large", thinking: "low" }),
      ).toEqual({ ...onClaude, thinking: "low" });
    });

    it("leaves a pinned row as it is, one that inherits its harness included", () => {
      const stored = {
        "review.model": "fake/other",
        "verify.harness": "scripted",
        "verify.model": "large",
      };
      const { configured } = resolveRow(claude(), stored, "default");
      expect(resolveRow(claude(), stored, "review", configured)).toMatchObject({
        choice: { harness: "pi", model: "fake/other" },
        fallbacks: [],
      });
      expect(
        resolveRow(claude(), stored, "verify", configured).choice,
      ).toMatchObject({ harness: "scripted", model: "large" });
      const pinned = { "default.model": "fake/other" };
      expect(resolveRow(claude(), pinned, "default").choice).toMatchObject({
        harness: "pi",
        model: "fake/other",
      });
    });
  });
});

describe("defaultChoice and spawnChoice", () => {
  it("reads the default row the workflow stores for the repository, from any of its worktrees", async () => {
    const bare = createBareRepo();
    cleanups.push(bare.cleanup);
    const directory = settingsDirectory(fs.realpathSync(bare.root));
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "orca.json"),
      JSON.stringify({
        "default.harness": "scripted",
        "default.model": "large",
        "default.thinking": "low",
        // A stage row is not the default row.
        "review.model": "small",
      }),
    );
    const choice = await defaultChoice(exec, ctx({ cwd: bare.feature }));
    expect(choice).toEqual({
      harness: "scripted",
      model: "large",
      thinking: "low",
    });
    expect(spawnChoice(choice)).toEqual({
      harness: "scripted",
      model: "large",
      thinking: "low",
    });
  });

  it("says which stored cells of the default row are offered no more, beside what stands in for them", async () => {
    const bare = createBareRepo();
    cleanups.push(bare.cleanup);
    const directory = settingsDirectory(fs.realpathSync(bare.root));
    fs.mkdirSync(directory, { recursive: true });
    const store = (stored: Record<string, string>) =>
      fs.writeFileSync(
        path.join(directory, "orca.json"),
        JSON.stringify(stored),
      );
    const session = ctx({ cwd: bare.feature });
    // A model whose provider the session has no more: the session's stands in.
    store({ "default.model": "gone/model", "default.thinking": "low" });
    const row = await defaultRow(exec, session);
    expect(row).toEqual({
      choice: { harness: "pi", model: "fake/model", thinking: "low" },
      ignored: ["model"],
    });
    // Whoever only asks what to run on gets that, as before.
    expect(await defaultChoice(exec, session)).toEqual(row.choice);
    store({ "default.harness": "retired", "default.thinking": "endless" });
    expect((await defaultRow(exec, session)).ignored).toEqual([
      "harness",
      "thinking",
    ]);
    store({ "default.model": "fake/other" });
    expect(await defaultRow(exec, session)).toEqual({
      choice: { harness: "pi", model: "fake/other", thinking: "medium" },
      ignored: [],
    });
  });

  it("is pi on the session's model outside a bare-repository layout, and leaves out what nothing supplies", async () => {
    const outside = {
      exec: async () => ({
        stdout: "",
        stderr: "",
        code: 128,
        killed: false,
        truncated: false,
      }),
    };
    expect(await defaultChoice(outside, ctx())).toEqual({
      harness: "pi",
      model: "fake/model",
      thinking: "medium",
    });
    expect(spawnChoice({ harness: BARE, model: null, thinking: null })).toEqual(
      { harness: "bare" },
    );
  });
});
