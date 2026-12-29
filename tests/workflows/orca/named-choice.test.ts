import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  configDirectory,
  resolveModels,
} from "../../../src/workflows/orca/config.ts";
import { namedChoice } from "../../../src/workflows/orca/named-choice.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

/** What a row resolves to where the repository's settings are `stored` and pi offers `models`. */
function setup(stored: Record<string, string>, models: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-named-"));
  roots.push(root);
  const repo: Repository = {
    commonDir: path.join(root, "repo.git"),
    root,
    storage: path.join(root, ".orca", "pi"),
  };
  fs.mkdirSync(configDirectory(repo), { recursive: true });
  fs.writeFileSync(
    path.join(configDirectory(repo), "orca.json"),
    JSON.stringify(stored),
  );
  const offered = models.map((name) => {
    const [provider, ...id] = name.split("/");
    return { provider, id: id.join("/"), reasoning: true };
  });
  const ctx = {
    cwd: root,
    mode: "print",
    model: { provider: "fake", id: "model" },
    thinkingLevel: "medium",
    modelRegistry: { getAvailable: () => offered, getAll: () => offered },
  } as unknown as ExtensionContext;
  return { ctx, resolved: resolveModels(ctx, repo) };
}

describe("namedChoice", () => {
  it("changes a part of what a spike was given, and never by the row", () => {
    const { ctx, resolved } = setup({}, ["fake/model", "fake/other"]);
    const kept = { harness: "claude", model: "claude-sonnet-5-6" };
    expect(
      namedChoice(ctx, resolved, "spike", { thinking: "low" }, kept).runs,
    ).toEqual({ ...kept, thinking: "low" });
    expect(
      namedChoice(ctx, resolved, "spike", { model: "fake/other" }, kept).runs,
    ).toMatchObject({ harness: "pi", model: "fake/other" });
  });

  it("holds a stored name to what is offered as the whole name it is", () => {
    // Another provider has a model with that very text for an id.
    const { ctx, resolved } = setup({}, ["fake/model", "gateway/local/astra"]);
    const kept = { harness: "pi", model: "local/astra" };
    for (const asked of [{}, { thinking: "low" }])
      expect(() => namedChoice(ctx, resolved, "spike", asked, kept)).toThrow(
        /does not offer "local\/astra"/,
      );
  });

  it.each([
    ["its own", "spike.model"],
    ["the default row's", "default.model"],
  ])(
    "refuses to put another model in the place of %s that is not offered any more",
    (_whose, key) => {
      const bare = setup({}, ["fake/model"]).resolved;
      expect(bare.ignored.spike).toEqual([]);
      const { ctx, resolved } = setup({ [key]: "gone/model" }, ["fake/model"]);
      expect(resolved.ignored.spike).toEqual(["model"]);
      expect(() =>
        namedChoice(ctx, resolved, "spike", { thinking: "low" }),
      ).toThrow("is not offered any more");
      // One they name is what runs.
      expect(
        namedChoice(ctx, resolved, "spike", { model: "fake/model" }).runs,
      ).toMatchObject({ model: "fake/model" });
    },
  );
});
