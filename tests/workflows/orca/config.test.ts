import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { setSetting } from "../../../src/core/menu/api.ts";
import { harnessAdapter } from "../../../src/core/subagents/api.ts";
import type { WorktreeSnapshot } from "../../../src/core/worktree/api.ts";
import {
  checksAtOnceKey,
  concreteChoice,
  configDefinition,
  configDirectory,
  defaultBase,
  defaultWorktreeKey,
  renderModels,
  resolveModels,
  rowChoices,
  thinkingLevels,
} from "../../../src/workflows/orca/config.ts";
import { stages } from "../../../src/workflows/orca/contracts.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A repository layout: `<root>/repo.git` beside `<root>/.orca`, plus a worktree cwd. */
function repo(): Repository & { worktree: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-config-"));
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

function ctx(
  cwd: string,
  session: {
    model?: { provider: string; id: string };
    thinking?: string;
    available?: Array<{ provider: string; id: string }>;
  } = {},
): ExtensionContext {
  return {
    cwd,
    mode: "print",
    model: session.model ?? { provider: "fake", id: "model" },
    thinkingLevel: session.thinking ?? "medium",
    modelRegistry: {
      getAvailable: () =>
        session.available ?? [
          { provider: "fake", id: "model" },
          { provider: "fake", id: "other" },
        ],
    },
  } as unknown as ExtensionContext;
}

function stored(r: Repository): Record<string, string> {
  return JSON.parse(
    fs.readFileSync(path.join(configDirectory(r), "orca.json"), "utf8"),
  );
}

const claudeModels = harnessAdapter("claude").models ?? [];

describe("configDefinition", () => {
  it("offers every registered harness, and nothing else", () => {
    const r = repo();
    const def = configDefinition(ctx(r.worktree), r);
    const values = (key: string) =>
      def.properties
        .find((property) => property.key === key)
        ?.options.map((option) => option.value);
    expect(values("default.harness")).toEqual(["pi", "claude"]);
    expect(values("implement.harness")).toEqual(["inherit", "pi", "claude"]);
    expect(def.tabs?.at(-1)).toMatchObject({
      columns: ["Harness", "Model", "Thinking"],
      rows: expect.arrayContaining([
        {
          label: "Default",
          keys: ["default.harness", "default.model", "default.thinking"],
        },
        {
          label: "Doctor",
          keys: ["doctor.harness", "doctor.model", "doctor.thinking"],
        },
      ]),
    });
  });

  it("offers session then the registry's models to the default row, inherit to stage rows", () => {
    const r = repo();
    const def = configDefinition(ctx(r.worktree), r);
    const values = (key: string) =>
      def.properties
        .find((property) => property.key === key)
        ?.options.map((option) => option.value);

    // The static list is every harness's; the row's harness narrows it.
    expect(values("default.model")).toEqual([
      "session",
      "fake/model",
      "fake/other",
      "default",
      ...claudeModels,
    ]);
    expect(values("default.thinking")).toEqual(["session", ...thinkingLevels]);
    expect(values("implement.model")).toEqual([
      "inherit",
      "fake/model",
      "fake/other",
      ...claudeModels,
    ]);
    expect(values("implement.thinking")).toEqual([
      "inherit",
      ...thinkingLevels,
    ]);
    expect(def.properties.map((property) => property.default)).toEqual([
      // How many checks run at once.
      "1",
      "pi",
      "session",
      "session",
      ...Array(27).fill("inherit"),
    ]);
    expect(
      def.properties.find((property) => property.key === "spec.model")?.label,
    ).toBe("Spec model");
  });

  it("dedupes a model the registry lists twice", () => {
    const r = repo();
    const def = configDefinition(
      ctx(r.worktree, {
        available: [
          { provider: "fake", id: "model" },
          { provider: "fake", id: "model" },
        ],
      }),
      r,
    );

    expect(def.properties[2].options.map((option) => option.value)).toEqual([
      "session",
      "fake/model",
      "default",
      ...claudeModels,
    ]);
  });
});

describe("resolveModels", () => {
  it("resolves everything to the session's model and thinking when nothing is stored", () => {
    const r = repo();

    const resolved = resolveModels(ctx(r.worktree), r);

    for (const stage of stages) {
      expect(resolved.models[stage]).toEqual({
        harness: "pi",
        model: "fake/model",
        thinking: "medium",
      });
    }
    expect(resolved.defaults).toEqual({
      harness: "pi",
      model: "fake/model",
      thinking: "medium",
    });
    expect(resolved.fallbacks).toEqual([]);
  });

  it("reads the same file from every worktree and lets stage rows override the default", () => {
    const r = repo();
    const a = ctx(r.worktree);
    const b = ctx(path.join(r.root, "other-worktree"));
    const def = configDefinition(a, r);
    expect(def.directory).toBe(path.join(r.root, ".orca", "configs"));
    setSetting(a.cwd, def, "default.model", "fake/other");
    setSetting(a.cwd, def, "default.thinking", "high");
    setSetting(a.cwd, def, "code-review.model", "fake/model");
    setSetting(a.cwd, def, "code-review.thinking", "inherit");
    setSetting(a.cwd, def, "verify.thinking", "low");

    const resolved = resolveModels(b, r);

    expect(resolved.models["code-review"]).toEqual({
      harness: "pi",
      model: "fake/model",
      thinking: "high",
    });
    expect(resolved.models.verify).toEqual({
      harness: "pi",
      model: "fake/other",
      thinking: "low",
    });
    expect(resolved.models.implement).toEqual({
      harness: "pi",
      model: "fake/other",
      thinking: "high",
    });
    expect(resolved.fallbacks).toEqual([]);
    expect(fs.existsSync(path.join(r.worktree, ".pi"))).toBe(false);
  });

  it("resolves the doctor row apart from the run stages, inheriting the default", () => {
    const r = repo();
    const a = ctx(r.worktree);
    const def = configDefinition(a, r);
    setSetting(a.cwd, def, "default.model", "fake/other");

    const inherited = resolveModels(a, r);
    expect(inherited.tools.doctor).toEqual({
      harness: "pi",
      model: "fake/other",
      thinking: "medium",
    });
    // Never part of the run contract's stage table.
    expect(Object.keys(inherited.models)).toEqual([...stages]);

    setSetting(a.cwd, def, "doctor.model", "fake/model");
    setSetting(a.cwd, def, "doctor.thinking", "high");
    expect(resolveModels(a, r).tools.doctor).toEqual({
      harness: "pi",
      model: "fake/model",
      thinking: "high",
    });
  });

  it("keeps offering a row pi's models when only the session's own puts it on claude", () => {
    const r = repo();
    const a = {
      ...ctx(r.worktree),
      model: { provider: "claude-code", id: "claude-opus-5-6" },
    } as ExtensionContext;
    const resolved = resolveModels(a, r);
    expect(resolved.models["code-review"]).toMatchObject({
      harness: "claude",
      model: "claude-opus-5-6",
    });
    expect(resolved.harnesses["code-review"]).toBe("pi");
    expect(rowChoices(a, r, ["code-review"]).models).toContain("fake/other");
    expect(renderModels(resolved)).toContain("claude · claude-opus-5-6");
  });

  it("gives health's validator a row of its own, which inherits the default", () => {
    const r = repo();
    const a = ctx(r.worktree);
    expect(resolveModels(a, r).tools.health).toEqual(
      resolveModels(a, r).tools.doctor,
    );
    setSetting(a.cwd, configDefinition(a, r), "health.thinking", "high");
    expect(resolveModels(a, r).tools.health.thinking).toBe("high");
    expect(resolveModels(a, r).tools.doctor.thinking).not.toBe("high");
  });

  it("gives spikes a row of their own, on any harness, outside the run contract", () => {
    const r = repo();
    const a = ctx(r.worktree);
    const def = configDefinition(a, r);
    expect(resolveModels(a, r).tools.spike).toEqual({
      harness: "pi",
      model: "fake/model",
      thinking: "medium",
    });
    expect(
      def.properties
        .find((property) => property.key === "spike.harness")
        ?.options.map((option) => option.value),
    ).toEqual(["inherit", "pi", "claude"]);
    setSetting(a.cwd, def, "spike.thinking", "high");
    const resolved = resolveModels(a, r);
    expect(resolved.tools.spike.thinking).toBe("high");
    expect(Object.keys(resolved.models)).toEqual([...stages]);
  });

  it("falls back to the default row for a stage model that is no longer available, naming the row", () => {
    const r = repo();
    const wide = ctx(r.worktree, {
      available: [
        { provider: "fake", id: "model" },
        { provider: "gone", id: "model" },
      ],
    });
    const def = configDefinition(wide, r);
    setSetting(wide.cwd, def, "implement.model", "gone/model");
    setSetting(wide.cwd, def, "default.model", "fake/model");

    const resolved = resolveModels(ctx(r.worktree), r);

    expect(resolved.models.implement.model).toBe("fake/model");
    expect(resolved.fallbacks).toEqual(["implement.model"]);
    // The stale value stays on disk for when the model comes back.
    expect(stored(r)["implement.model"]).toBe("gone/model");
  });

  it("reads a model pinned under a renamed provider as the same model, without a fallback", () => {
    const r = repo();
    fs.mkdirSync(configDirectory(r), { recursive: true });
    fs.writeFileSync(
      path.join(configDirectory(r), "orca.json"),
      JSON.stringify({ "implement.model": "azure-openai-responses/gpt-5" }),
    );

    const resolved = resolveModels(
      ctx(r.worktree, {
        available: [
          { provider: "fake", id: "model" },
          { provider: "azure", id: "gpt-5" },
        ],
      }),
      r,
    );

    expect(resolved.models.implement.model).toBe("azure/gpt-5");
    expect(resolved.fallbacks).toEqual([]);
    // The file keeps what was written.
    expect(stored(r)["implement.model"]).toBe("azure-openai-responses/gpt-5");
  });

  it("falls back to the session for a stale default row, and a stage inheriting it follows", () => {
    const r = repo();
    const wide = ctx(r.worktree, {
      available: [
        { provider: "fake", id: "model" },
        { provider: "gone", id: "model" },
      ],
    });
    const def = configDefinition(wide, r);
    setSetting(wide.cwd, def, "default.model", "gone/model");
    setSetting(wide.cwd, def, "implement.model", "inherit");
    fs.writeFileSync(
      path.join(configDirectory(r), "orca.json"),
      JSON.stringify({ ...stored(r), "implement.thinking": "deep" }),
    );

    const resolved = resolveModels(
      ctx(r.worktree, { model: { provider: "s", id: "m" }, thinking: "low" }),
      r,
    );

    expect(resolved.models.implement).toEqual({
      harness: "pi",
      model: "s/m",
      thinking: "low",
    });
    expect(resolved.fallbacks).toEqual(["default.model", "implement.thinking"]);
  });

  it("yields null when the session has no model or an unsupported thinking level", () => {
    const r = repo();
    const bare = {
      cwd: r.worktree,
      mode: "print",
      model: undefined,
      thinkingLevel: "max",
      modelRegistry: { getAvailable: () => [] },
    } as unknown as ExtensionContext;

    const resolved = resolveModels(bare, r);

    expect(resolved.models.spec).toEqual({
      harness: "pi",
      model: null,
      thinking: null,
    });
    expect(renderModels(resolved)).toContain(
      "spec         pi · (no session model) · (no session thinking)",
    );
    // Nothing concrete to freeze: an attempt cannot start on this row.
    expect(() => concreteChoice("spec", resolved.models.spec)).toThrow(
      "No spec model on pi: choose one with /orca config",
    );
    expect(() =>
      concreteChoice("spec", { ...resolved.models.spec, model: "fake/model" }),
    ).toThrow("No spec thinking level on pi");
    expect(
      concreteChoice("spec", {
        harness: "pi",
        model: "fake/model",
        thinking: "low",
      }),
    ).toEqual({ harness: "pi", model: "fake/model", thinking: "low" });
  });
});

describe("renderModels", () => {
  it("prints one aligned line per stage and the rows that fell back", () => {
    const r = repo();
    const text = renderModels({
      ...resolveModels(ctx(r.worktree), r),
      fallbacks: ["code-review.model"],
    });

    expect(text.split("\n")).toEqual([
      "research     pi · fake/model · medium",
      "spec         pi · fake/model · medium",
      "plan-review  pi · fake/model · medium",
      "implement    pi · fake/model · medium",
      "code-review  pi · fake/model · medium",
      "verify       pi · fake/model · medium",
      "doctor       pi · fake/model · medium",
      "spike        pi · fake/model · medium",
      "health       pi · fake/model · medium",
      "Ignored stored values no longer offered: code-review.model",
    ]);
  });
});

describe("configDefinition layout", () => {
  const snapshot = (defaultName?: string): WorktreeSnapshot => {
    const entry = (name: string, branch?: string) => ({
      path: `/r/${name}`,
      name,
      head: "abc",
      branch,
      locked: false,
      lockedReason: undefined,
    });
    return {
      root: "/r",
      commonDir: "/r/repo.git",
      active: "/r/main",
      default: defaultName && `/r/${defaultName}`,
      scratch: [],
      entries: [entry("main", "main"), entry("spike")],
    };
  };

  it("has no default worktree without a worktree layout, and how many checks run at once", () => {
    const r = repo();
    const def = configDefinition(ctx(r.worktree), r);
    expect(def.tabs).toMatchObject([
      { title: "General", keys: [checksAtOnceKey] },
      { title: "Models" },
    ]);
  });

  it.each([
    ["main", ["main", "spike"], "main", "spike", "spike"],
    [undefined, ["none", "main", "spike"], "none", "none", null],
  ] as const)(
    "puts the default worktree (%s) on a General tab, written through the caller",
    async (current, offered, shown, chosen, written) => {
      const r = repo();
      const writes: Array<string | null> = [];
      const def = configDefinition(ctx(r.worktree), r, {
        snapshot: snapshot(current),
        write: async (name) => {
          writes.push(name);
        },
      });
      expect(def.tabs?.map((tab) => tab.title)).toEqual(["General", "Models"]);
      const row = def.properties[0];
      expect(row.key).toBe(defaultWorktreeKey);
      expect(row.options.map((option) => option.value)).toEqual(offered);
      expect(row.external?.value).toBe(shown);
      await row.external?.write(chosen);
      expect(writes).toEqual([written]);
    },
  );

  it("resolves the base to the default worktree's branch, or null", () => {
    expect(defaultBase(snapshot("main"))).toBe("main");
    expect(defaultBase(snapshot("spike"))).toBeNull();
    expect(defaultBase(snapshot())).toBeNull();
    expect(defaultBase(undefined)).toBeNull();
  });
});
