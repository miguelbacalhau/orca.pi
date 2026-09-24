import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { setSetting } from "../../../src/core/menu/api.ts";
import type { WorktreeSnapshot } from "../../../src/core/worktree/api.ts";
import {
  configDefinition,
  configDirectory,
  defaultBase,
  defaultKeys,
  defaultWorktreeKey,
  renderModels,
  resolveModels,
  stageKeys,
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

describe("configDefinition", () => {
  it("declares two default rows then two rows per stage and tool row, under <root>/.orca/configs", () => {
    const r = repo();
    const def = configDefinition(ctx(r.worktree), r);

    expect(def.title).toBe("Orca config");
    expect(def.file).toBe("orca");
    expect(def.directory).toBe(path.join(r.root, ".orca", "configs"));
    expect(def.properties.map((property) => property.key)).toEqual([
      "default.model",
      "default.thinking",
      ...stages.flatMap((stage) => [`${stage}.model`, `${stage}.thinking`]),
      "doctor.model",
      "doctor.thinking",
    ]);
    expect(def.properties).toHaveLength(20);
    expect(stageKeys("review")).toEqual({
      model: "review.model",
      thinking: "review.thinking",
    });
    expect(defaultKeys).toEqual({
      model: "default.model",
      thinking: "default.thinking",
    });
  });

  it("offers session then the registry's models to the default row, inherit to stage rows", () => {
    const r = repo();
    const def = configDefinition(ctx(r.worktree), r);
    const values = (key: string) =>
      def.properties
        .find((property) => property.key === key)
        ?.options.map((option) => option.value);

    expect(values("default.model")).toEqual([
      "session",
      "fake/model",
      "fake/other",
    ]);
    expect(values("default.thinking")).toEqual(["session", ...thinkingLevels]);
    expect(values("implement.model")).toEqual([
      "inherit",
      "fake/model",
      "fake/other",
    ]);
    expect(values("implement.thinking")).toEqual([
      "inherit",
      ...thinkingLevels,
    ]);
    expect(def.properties.map((property) => property.default)).toEqual([
      "session",
      "session",
      ...Array(18).fill("inherit"),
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

    expect(def.properties[0].options.map((option) => option.value)).toEqual([
      "session",
      "fake/model",
    ]);
  });
});

describe("resolveModels", () => {
  it("resolves everything to the session's model and thinking when nothing is stored", () => {
    const r = repo();

    const resolved = resolveModels(ctx(r.worktree), r);

    for (const stage of stages) {
      expect(resolved.models[stage]).toEqual({
        model: "fake/model",
        thinking: "medium",
      });
    }
    expect(resolved.fallbacks).toEqual([]);
  });

  it("reads the same file from every worktree and lets stage rows override the default", () => {
    const r = repo();
    const a = ctx(r.worktree);
    const b = ctx(path.join(r.root, "other-worktree"));
    const def = configDefinition(a, r);
    setSetting(a, def, "default.model", "fake/other");
    setSetting(a, def, "default.thinking", "high");
    setSetting(a, def, "review.model", "fake/model");
    setSetting(a, def, "review.thinking", "inherit");
    setSetting(a, def, "verify.thinking", "low");

    const resolved = resolveModels(b, r);

    expect(resolved.models.review).toEqual({
      model: "fake/model",
      thinking: "high",
    });
    expect(resolved.models.verify).toEqual({
      model: "fake/other",
      thinking: "low",
    });
    expect(resolved.models.implement).toEqual({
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
    setSetting(a, def, "default.model", "fake/other");

    const inherited = resolveModels(a, r);
    expect(inherited.tools.doctor).toEqual({
      model: "fake/other",
      thinking: "medium",
    });
    // Never part of the run contract's stage table.
    expect(Object.keys(inherited.models)).toEqual([...stages]);

    setSetting(a, def, "doctor.model", "fake/model");
    setSetting(a, def, "doctor.thinking", "high");
    expect(resolveModels(a, r).tools.doctor).toEqual({
      model: "fake/model",
      thinking: "high",
    });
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
    setSetting(wide, def, "implement.model", "gone/model");
    setSetting(wide, def, "default.model", "fake/model");

    const resolved = resolveModels(ctx(r.worktree), r);

    expect(resolved.models.implement.model).toBe("fake/model");
    expect(resolved.fallbacks).toEqual(["implement.model"]);
    // The stale value stays on disk for when the model comes back.
    expect(stored(r)["implement.model"]).toBe("gone/model");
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
    setSetting(wide, def, "default.model", "gone/model");
    setSetting(wide, def, "plan.model", "inherit");
    fs.writeFileSync(
      path.join(configDirectory(r), "orca.json"),
      JSON.stringify({ ...stored(r), "plan.thinking": "deep" }),
    );

    const resolved = resolveModels(
      ctx(r.worktree, { model: { provider: "s", id: "m" }, thinking: "low" }),
      r,
    );

    expect(resolved.models.plan).toEqual({ model: "s/m", thinking: "low" });
    expect(resolved.fallbacks).toEqual(["default.model", "plan.thinking"]);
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

    expect(resolved.models.spec).toEqual({ model: null, thinking: null });
    expect(renderModels(resolved)).toContain(
      "spec       (no session model) · (no session thinking)",
    );
  });
});

describe("renderModels", () => {
  it("prints one aligned line per stage and the rows that fell back", () => {
    const r = repo();
    const text = renderModels({
      ...resolveModels(ctx(r.worktree), r),
      fallbacks: ["review.model"],
    });

    expect(text.split("\n")).toEqual([
      "research   fake/model · medium",
      "spec       fake/model · medium",
      "plan       fake/model · medium",
      "reconcile  fake/model · medium",
      "implement  fake/model · medium",
      "review     fake/model · medium",
      "repair     fake/model · medium",
      "verify     fake/model · medium",
      "doctor     fake/model · medium",
      "Ignored stored values no longer offered: review.model",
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
      entries: [entry("main", "main"), entry("spike")],
    };
  };

  it("is only the models grid without a worktree layout", () => {
    const r = repo();
    const def = configDefinition(ctx(r.worktree), r);
    expect(def.tabs).toEqual([
      {
        title: "Models",
        columns: ["Model", "Thinking"],
        rows: [
          { label: "Default", keys: ["default.model", "default.thinking"] },
          ...stages.map((stage) => ({
            label: stage.charAt(0).toUpperCase() + stage.slice(1),
            keys: [`${stage}.model`, `${stage}.thinking`],
          })),
          { label: "Doctor", keys: ["doctor.model", "doctor.thinking"] },
        ],
      },
    ]);
  });

  it("puts the default worktree on a General tab, written through the caller", async () => {
    const r = repo();
    const writes: Array<string | null> = [];
    const def = configDefinition(ctx(r.worktree), r, {
      snapshot: snapshot("main"),
      write: async (name) => {
        writes.push(name);
      },
    });
    expect(def.tabs?.map((tab) => tab.title)).toEqual(["General", "Models"]);
    const row = def.properties[0];
    expect(row.key).toBe(defaultWorktreeKey);
    expect(row.options.map((option) => option.value)).toEqual([
      "main",
      "spike",
    ]);
    expect(row.external?.value).toBe("main");
    await row.external?.write("spike");
    expect(writes).toEqual(["spike"]);
  });

  it("offers none only when no default is set, and writing it clears", async () => {
    const r = repo();
    const writes: Array<string | null> = [];
    const def = configDefinition(ctx(r.worktree), r, {
      snapshot: snapshot(),
      write: async (name) => {
        writes.push(name);
      },
    });
    const row = def.properties[0];
    expect(row.options.map((option) => option.value)).toEqual([
      "none",
      "main",
      "spike",
    ]);
    expect(row.external?.value).toBe("none");
    await row.external?.write("none");
    expect(writes).toEqual([null]);
  });

  it("resolves the base to the default worktree's branch, or null", () => {
    expect(defaultBase(snapshot("main"))).toBe("main");
    expect(defaultBase(snapshot("spike"))).toBeNull();
    expect(defaultBase(snapshot())).toBeNull();
    expect(defaultBase(undefined)).toBeNull();
  });
});
