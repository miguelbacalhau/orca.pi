import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSetting, setSettings } from "../../../src/core/menu/api.ts";
import { createOrcaCommand } from "../../../src/workflows/orca/commands.ts";
import {
  availableModels,
  concreteChoice,
  configDefinition,
  configDirectory,
  renderModels,
  resolveModels,
  rowChoices,
} from "../../../src/workflows/orca/config.ts";
import {
  stageConfigSchema,
  stages,
} from "../../../src/workflows/orca/contracts.ts";
import { validateModels } from "../../../src/workflows/orca/runtime.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";
import {
  SCRIPTED,
  scriptedHarness,
} from "../../core/subagents/fixtures/harnesses.ts";

/**
 * Rows on more than one harness. Only pi is registered until the Claude
 * adapter lands, so the registry is given two test harnesses here:
 * `scripted`, with models of its own and a default among them, and `bare`,
 * which names no default model.
 */
vi.mock("../../../src/core/subagents/api.ts", async (importOriginal) =>
  (
    await import("../../core/subagents/fixtures/harnesses.ts")
  ).withTestHarnesses(await importOriginal()),
);

const tempDirs: string[] = [];
beforeEach(() => {
  scriptedHarness.availability = { ok: true };
  scriptedHarness.asked = 0;
});
afterEach(() => {
  for (const dir of tempDirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function repo(): Repository & { worktree: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-harness-"));
  tempDirs.push(root);
  const worktree = path.join(root, "main");
  fs.mkdirSync(worktree);
  return {
    commonDir: path.join(root, "repo.git"),
    root,
    storage: path.join(root, ".orca", "pi"),
    worktree,
  };
}
function ctx(cwd: string) {
  const notify = vi.fn();
  const getApiKeyAndHeaders = vi.fn(async () => ({ ok: true }));
  const context = {
    cwd,
    mode: "print",
    model: { provider: "fake", id: "model" },
    thinkingLevel: "high",
    modelRegistry: {
      getAvailable: () => [
        { provider: "fake", id: "model" },
        { provider: "fake", id: "other" },
      ],
      getApiKeyAndHeaders,
    },
    ui: { notify },
  } as unknown as ExtensionCommandContext;
  return { context, notify, getApiKeyAndHeaders };
}
const file = (r: Repository) => path.join(configDirectory(r), "orca.json");
const stored = (r: Repository): Record<string, string> =>
  JSON.parse(fs.readFileSync(file(r), "utf8"));
function store(r: Repository, values: Record<string, string>): void {
  fs.mkdirSync(configDirectory(r), { recursive: true });
  fs.writeFileSync(file(r), JSON.stringify(values));
}

describe("the config menu across harnesses", () => {
  it("offers the registered adapters as harnesses, and no other", () => {
    const r = repo();
    const def = configDefinition(ctx(r.worktree).context, r);
    const values = (key: string) =>
      def.properties
        .find((property) => property.key === key)
        ?.options.map((option) => option.value);
    expect(values("default.harness")).toEqual(["pi", "scripted", "bare"]);
    expect(values("code-review.harness")).toEqual([
      "inherit",
      "pi",
      "scripted",
      "bare",
    ]);
  });

  it("offers a row the models and thinking levels of its own harness cell, the default row's when it inherits", () => {
    const r = repo();
    const { context } = ctx(r.worktree);
    const def = configDefinition(context, r);
    const offered = (key: string, values: Record<string, string>) => {
      const property = def.properties.find((p) => p.key === key);
      return property
        ?.dynamic?.((other) => values[other] ?? "inherit")
        .options.map((option) => option.value);
    };
    const pi = { "default.harness": "pi" };
    const scripted = { "default.harness": "scripted" };
    expect(offered("default.model", pi)).toEqual([
      "session",
      "fake/model",
      "fake/other",
    ]);
    // Only pi can run on the session's model.
    expect(offered("default.model", scripted)).toEqual([
      "default",
      "small",
      "large",
    ]);
    expect(offered("default.thinking", scripted)).toEqual([
      "session",
      "off",
      "low",
      "high",
    ]);
    // A stage row follows its own harness cell, else the default row's.
    expect(offered("code-review.model", scripted)).toEqual([
      "inherit",
      "small",
      "large",
    ]);
    expect(
      offered("code-review.model", {
        ...scripted,
        "code-review.harness": "pi",
      }),
    ).toEqual(["inherit", "fake/model", "fake/other"]);
    expect(
      offered("code-review.thinking", { ...pi, "code-review.harness": "bare" }),
    ).toEqual(["inherit", "off", "high"]);
    expect(availableModels(context, SCRIPTED)).toEqual(["small", "large"]);
  });

  it("revalidates a row when its harness changes: what the new harness does not offer is reset", () => {
    const r = repo();
    const { context } = ctx(r.worktree);
    const def = configDefinition(context, r);
    setSettings(context.cwd, def, [
      ["code-review.model", "fake/other"],
      ["code-review.thinking", "xhigh"],
      ["verify.model", "fake/model"],
    ]);
    // `scripted` offers neither the pi model nor `xhigh`.
    expect(
      setSettings(context.cwd, def, [["code-review.harness", "scripted"]]),
    ).toEqual(["code-review.model", "code-review.thinking"]);
    expect(stored(r)).toMatchObject({
      "code-review.harness": "scripted",
      "code-review.model": "inherit",
      "code-review.thinking": "inherit",
      "verify.model": "fake/model",
    });
    // The default row's harness governs every row that inherits it.
    expect(
      setSettings(context.cwd, def, [["default.harness", "scripted"]]),
    ).toEqual(["verify.model"]);
    expect(getSetting(context.cwd, def, "verify.model")).toBe("inherit");
    expect(resolveModels(context, r).fallbacks).toEqual([]);
  });
});

describe("resolveModels across harnesses", () => {
  it("resolves each row's harness first and its model on that harness", () => {
    const r = repo();
    const { context } = ctx(r.worktree);
    store(r, {
      "default.model": "fake/other",
      "code-review.harness": "scripted",
      "code-review.model": "large",
      "code-review.thinking": "low",
      "verify.harness": "scripted",
      "doctor.harness": "bare",
    });
    const resolved = resolveModels(context, r);
    expect(resolved.models.implement).toEqual({
      harness: "pi",
      model: "fake/other",
      thinking: "high",
    });
    expect(resolved.models["code-review"]).toEqual({
      harness: "scripted",
      model: "large",
      thinking: "low",
    });
    // Inheriting across harnesses takes the harness's own default model.
    expect(resolved.models.verify).toEqual({
      harness: "scripted",
      model: "small",
      thinking: "high",
    });
    expect(resolved.tools.doctor).toEqual({
      harness: "bare",
      model: null,
      thinking: "high",
    });
    expect(resolved.fallbacks).toEqual([]);
    expect(renderModels(resolved).split("\n")).toEqual(
      expect.arrayContaining([
        "implement    pi · fake/other · high",
        "code-review  scripted · large · low",
        "doctor       bare · (no default model) · high",
      ]),
    );
    // A harness that names no default needs an explicit model to freeze.
    expect(() => concreteChoice("doctor", resolved.tools.doctor)).toThrow(
      "No doctor model on bare: choose one with /orca config",
    );
    expect(Check(stageConfigSchema, resolved.models["code-review"])).toBe(true);
    expect(
      Check(stageConfigSchema, {
        ...resolved.models["code-review"],
        harness: "nope",
      }),
    ).toBe(false);
  });

  it("names a stored model the row's harness does not offer in the ignored-values line, and falls back", () => {
    const r = repo();
    const { context } = ctx(r.worktree);
    // Written by hand, or left from before the row changed harness.
    store(r, {
      "default.model": "fake/other",
      "code-review.harness": "scripted",
      "code-review.model": "fake/model",
    });
    const resolved = resolveModels(context, r);
    expect(resolved.models["code-review"]).toEqual({
      harness: "scripted",
      model: "small",
      thinking: "high",
    });
    expect(resolved.fallbacks).toEqual(["code-review.model"]);
    expect(renderModels(resolved)).toContain(
      "Ignored stored values no longer offered: code-review.model",
    );
    // The file keeps what was written.
    expect(stored(r)["code-review.model"]).toBe("fake/model");
  });
});

describe("/orca config across harnesses", () => {
  function command(r: Repository) {
    return createOrcaCommand({
      pi: {} as ExtensionAPI,
      getRepo: async () => r,
      doctor: async () => {},
      healthIds: async () => [],
      rowChoices: async (rows, harness) =>
        rowChoices(ctx(r.root).context, r, rows, harness),
    });
  }
  const said = (notify: ReturnType<typeof vi.fn>) =>
    String(notify.mock.calls.at(-1)?.[0]);

  it("saves a pi pin in a session on the Claude Code provider, whose other rows run on claude", async () => {
    const r = repo();
    const { context } = ctx(r.worktree);
    Object.assign(context, {
      model: { provider: "claude-code", id: "claude-opus-5-6" },
    });
    await command(r).handler("config code-review fake/model", context);
    const { models } = resolveModels(context, r);
    expect(models["code-review"]).toMatchObject({
      harness: "pi",
      model: "fake/model",
    });
    expect(models.implement).toMatchObject({
      harness: "claude",
      model: "claude-opus-5-6",
    });
  });

  it("sets a row's harness with its model, judged by that harness", async () => {
    const r = repo();
    const { context, notify } = ctx(r.worktree);
    await command(r).handler("config code-review scripted large low", context);
    expect(stored(r)).toEqual({
      "code-review.harness": "scripted",
      "code-review.model": "large",
      "code-review.thinking": "low",
    });
    expect(said(notify)).toContain("code-review  scripted · large · low");
    // A pi model is not one of the harness the row is on.
    await command(r).handler("config code-review fake/model", context);
    expect(said(notify)).toMatch(
      /^config: code-review: unknown model "fake\/model" on scripted; expected inherit or one of its models\nNothing was saved\./,
    );
    await command(r).handler(
      "config code-review scripted small xhigh",
      context,
    );
    expect(said(notify)).toContain(
      'code-review: unknown thinking level "xhigh" on scripted; expected one of inherit, off, low, high',
    );
    expect(stored(r)["code-review.model"]).toBe("large");
  });

  it("completes a row's models and thinking levels on the harness it is stored on, or the one typed", async () => {
    const r = repo();
    store(r, {
      "code-review.harness": "scripted",
      "verify.harness": "scripted",
    });
    const complete = async (line: string) =>
      (await command(r).getArgumentCompletions(line))?.map(
        (item) => item.label,
      );
    // A row already on `scripted` offers that harness's models, not pi's.
    expect(await complete("config code-review ")).toEqual([
      "pi",
      "scripted",
      "bare",
      "inherit",
      "small",
      "large",
    ]);
    expect(await complete("config implement ")).toEqual([
      "pi",
      "scripted",
      "bare",
      "inherit",
      "fake/model",
      "fake/other",
    ]);
    // Only the levels the row's harness accepts, typed or stored.
    expect(await complete("config code-review large ")).toEqual([
      "inherit",
      "off",
      "low",
      "high",
    ]);
    expect(await complete("config implement scripted large ")).toEqual([
      "inherit",
      "off",
      "low",
      "high",
    ]);
    expect(await complete("config default scripted ")).toEqual([
      "default",
      "small",
      "large",
    ]);
    // A bulk edit offers what every row accepts: across pi and scripted
    // rows, no model but the word for none, and the shared levels.
    expect(await complete("config all ")).toEqual([
      "pi",
      "scripted",
      "bare",
      "inherit",
    ]);
    expect(await complete("config all inherit ")).toEqual([
      "inherit",
      "off",
      "low",
      "high",
    ]);
    expect(await complete("config all scripted ")).toEqual([
      "inherit",
      "small",
      "large",
    ]);
  });

  it("checks every row of a bulk edit against its own harness before saving any", async () => {
    const r = repo();
    const { context, notify } = ctx(r.worktree);
    store(r, {
      "code-review.harness": "scripted",
      "verify.harness": "scripted",
    });
    const before = stored(r);
    // Valid for the two scripted rows, the first of which is not row one,
    // and for no pi row.
    await command(r).handler("config all small", context);
    const refused = said(notify);
    for (const row of stages.filter(
      (s) => s !== "code-review" && s !== "verify",
    ))
      expect(refused).toContain(`${row}: unknown model "small" on pi`);
    expect(refused).toContain('doctor: unknown model "small" on pi');
    expect(refused).not.toContain("code-review:");
    expect(refused).not.toContain("verify:");
    expect(refused).toContain("Nothing was saved.");
    expect(stored(r)).toEqual(before);
    // With the harness named, every row moves to it and takes the model.
    await command(r).handler("config all scripted small", context);
    const after = stored(r);
    for (const row of [...stages, "doctor"]) {
      expect(after[`${row}.harness`]).toBe("scripted");
      expect(after[`${row}.model`]).toBe("small");
    }
  });

  it("leaves another row's pin alone, even one the menu no longer offers as written", async () => {
    const r = repo();
    const { context, notify } = ctx(r.worktree);
    const wide = {
      ...context,
      modelRegistry: {
        getAvailable: () => [
          { provider: "fake", id: "model" },
          { provider: "azure", id: "gpt-5" },
        ],
      },
    } as unknown as typeof context;
    // A pin under a provider's old name, which still resolves, and one
    // whose model is gone, which is reported: neither is this edit's.
    const pins = {
      "code-review.model": "azure-openai-responses/gpt-5",
      "verify.model": "gone/model",
    };
    store(r, pins);
    await command(r).handler("config doctor fake/model", wide);
    expect(stored(r)).toEqual({ ...pins, "doctor.model": "fake/model" });
    expect(said(notify)).toContain("code-review  pi · azure/gpt-5 · high");
    expect(said(notify)).not.toContain("Reset to their defaults");
    expect(said(notify)).toContain(
      "Ignored stored values no longer offered: verify.model",
    );
  });

  it("resets what a harness change leaves stale, and says which keys", async () => {
    const r = repo();
    const { context, notify } = ctx(r.worktree);
    store(r, { "implement.model": "fake/other", "default.thinking": "xhigh" });
    await command(r).handler("config default scripted", context);
    expect(stored(r)).toEqual({
      "default.harness": "scripted",
      "default.thinking": "session",
      "implement.model": "inherit",
    });
    expect(said(notify)).toContain(
      "Reset to their defaults, not offered by the row's harness: default.thinking, implement.model",
    );
    expect(said(notify)).toContain("implement    scripted · small · high");
  });
});

describe("the preflight across harnesses", () => {
  const rows = {
    implement: { harness: "pi", model: "fake/model", thinking: "high" },
    "code-review": { harness: SCRIPTED, model: "large", thinking: "low" },
    repair: { harness: SCRIPTED, model: "small", thinking: "low" },
  } as const;

  it("checks a pi row's model and key, and another harness only for its adapter's availability", async () => {
    const { context, getApiKeyAndHeaders } = ctx("/r/main");
    await expect(
      validateModels(context as ExtensionContext, {
        options: { models: rows },
      }),
    ).resolves.toBeUndefined();
    // No credential is looked up for a row that is not pi's, and the
    // adapter is asked once however many rows run on it.
    expect(getApiKeyAndHeaders).toHaveBeenCalledOnce();
    expect(scriptedHarness.asked).toBe(1);
  });

  it("refuses a row whose harness is unavailable, with the adapter's reason", async () => {
    const { context } = ctx("/r/main");
    scriptedHarness.availability = {
      ok: false,
      reason: '"scripted" 1.0.0 is older than 2.0.0',
    };
    await expect(
      validateModels(context as ExtensionContext, {
        options: { models: rows },
      }),
    ).rejects.toThrow(
      'Unavailable code-review harness scripted: "scripted" 1.0.0 is older than 2.0.0',
    );
    // A row the attempt does not use is not checked.
    await expect(
      validateModels(
        context as ExtensionContext,
        { options: { models: rows } },
        ["implement"],
      ),
    ).resolves.toBeUndefined();
  });

  it("does not look a scripted model up in pi's registry", async () => {
    const { context } = ctx("/r/main");
    // `large` is no pi model; only a pi row would refuse it.
    await expect(
      validateModels(context as ExtensionContext, {
        options: { models: { verify: rows["code-review"] } },
      }),
    ).resolves.toBeUndefined();
    await expect(
      validateModels(context as ExtensionContext, {
        options: {
          models: { verify: { ...rows["code-review"], harness: "pi" } },
        },
      }),
    ).rejects.toThrow("Unavailable pinned verify model/authentication: large");
  });
});
