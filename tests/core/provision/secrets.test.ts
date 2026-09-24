import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  countSecrets,
  placeSecrets,
  removeSecrets,
} from "../../../src/core/provision/api.ts";
import {
  type BareRepo,
  commitFile,
  createBareRepo,
  exec,
} from "../worktree/fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A bare layout whose `main` ignores `.env` files and `config/local.json`. */
function layout(): BareRepo {
  const bare = createBareRepo();
  cleanups.push(bare.cleanup);
  commitFile(bare.main, ".gitignore", ".env\nconfig/local.json\n");
  return bare;
}

function secret(root: string, rel: string, content = `${rel}\n`): string {
  const file = path.join(root, ".orca", "secrets", rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

describe("placeSecrets", () => {
  it("links each ignored destination with a relative symlink", async () => {
    const bare = layout();
    secret(bare.root, ".env", "TOKEN=1\n");
    secret(bare.root, "apps/api/.env", "TOKEN=2\n");
    secret(bare.root, "config/local.json", "{}\n");

    const results = await placeSecrets(exec, bare.root, bare.main);

    expect(results).toEqual([
      { path: ".env", outcome: "linked" },
      { path: "apps/api/.env", outcome: "linked" },
      { path: "config/local.json", outcome: "linked" },
    ]);
    expect(fs.readlinkSync(path.join(bare.main, ".env"))).toBe(
      "../.orca/secrets/.env",
    );
    expect(fs.readlinkSync(path.join(bare.main, "apps/api/.env"))).toBe(
      "../../../.orca/secrets/apps/api/.env",
    );
    expect(fs.readFileSync(path.join(bare.main, "apps/api/.env"), "utf8")).toBe(
      "TOKEN=2\n",
    );
    // Relative links survive the whole root moving.
    const moved = `${bare.root}-moved`;
    fs.renameSync(bare.root, moved);
    try {
      expect(fs.readFileSync(path.join(moved, "main", ".env"), "utf8")).toBe(
        "TOKEN=1\n",
      );
    } finally {
      fs.renameSync(moved, bare.root);
    }
  });

  it("is idempotent and reports an absent tree as nothing", async () => {
    const bare = layout();
    expect(await placeSecrets(exec, bare.root, bare.main)).toEqual([]);
    expect(countSecrets(bare.root)).toBeUndefined();
    secret(bare.root, ".env");
    await placeSecrets(exec, bare.root, bare.main);
    expect(await placeSecrets(exec, bare.root, bare.main)).toEqual([
      { path: ".env", outcome: "ok" },
    ]);
    expect(countSecrets(bare.root)).toBe(1);
  });

  it("never places a secret where git would track it", async () => {
    const bare = layout();
    secret(bare.root, "notes.txt");
    // Tracked, and so not ignored even though a rule would match it.
    commitFile(bare.main, "tracked.env", "x\n");
    fs.appendFileSync(path.join(bare.main, ".gitignore"), "tracked.env\n");
    secret(bare.root, "tracked.env");

    const results = await placeSecrets(exec, bare.root, bare.main);

    expect(results).toEqual([
      { path: "notes.txt", outcome: "unignored" },
      { path: "tracked.env", outcome: "unignored" },
    ]);
    expect(fs.existsSync(path.join(bare.main, "notes.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(bare.main, "tracked.env"), "utf8")).toBe(
      "x\n",
    );
  });

  it("never overwrites a real file or someone else's symlink", async () => {
    const bare = layout();
    secret(bare.root, ".env");
    secret(bare.root, "config/local.json");
    fs.writeFileSync(path.join(bare.main, ".env"), "mine\n");
    const foreign = path.join(bare.root, "elsewhere.json");
    fs.writeFileSync(foreign, "{}\n");
    fs.mkdirSync(path.join(bare.main, "config"));
    fs.symlinkSync(foreign, path.join(bare.main, "config/local.json"));

    const results = await placeSecrets(exec, bare.root, bare.main);

    expect(results).toEqual([
      { path: ".env", outcome: "skipped-exists" },
      { path: "config/local.json", outcome: "skipped-exists" },
    ]);
    expect(fs.readFileSync(path.join(bare.main, ".env"), "utf8")).toBe(
      "mine\n",
    );
    expect(fs.readlinkSync(path.join(bare.main, "config/local.json"))).toBe(
      foreign,
    );
  });

  it("repairs its own misspelled link and sweeps links whose source is gone", async () => {
    const bare = layout();
    const source = secret(bare.root, ".env");
    const gone = secret(bare.root, "config/local.json");
    // Ours by resolved target, but spelled absolutely.
    fs.symlinkSync(source, path.join(bare.main, ".env"));
    fs.mkdirSync(path.join(bare.main, "config"));
    fs.symlinkSync(
      "../../.orca/secrets/config/local.json",
      path.join(bare.main, "config/local.json"),
    );
    fs.rmSync(gone);

    const results = await placeSecrets(exec, bare.root, bare.main);

    expect(results).toEqual([
      { path: ".env", outcome: "relinked" },
      { path: "config/local.json", outcome: "skipped-gone" },
    ]);
    expect(fs.readlinkSync(path.join(bare.main, ".env"))).toBe(
      "../.orca/secrets/.env",
    );
    expect(
      fs.existsSync(path.join(bare.main, "config/local.json")) ||
        isLink(path.join(bare.main, "config/local.json")),
    ).toBe(false);
  });

  it("decides ownership by the resolved target, not the spelling", async () => {
    const bare = layout();
    secret(bare.root, ".env");
    // A dangling link into a look-alike tree, at the same relative path.
    fs.mkdirSync(path.join(bare.main, "config"));
    fs.symlinkSync(
      "../../backup.orca/secrets/config/local.json",
      path.join(bare.main, "config/local.json"),
    );

    await placeSecrets(exec, bare.root, bare.main);
    removeSecrets(bare.root, bare.main);

    expect(isLink(path.join(bare.main, "config/local.json"))).toBe(true);
  });

  it("skips anything that is not a regular file inside the tree", async () => {
    const bare = layout();
    const real = secret(bare.root, ".env");
    fs.symlinkSync(real, path.join(bare.root, ".orca", "secrets", "alias"));

    const results = await placeSecrets(exec, bare.root, bare.main);

    expect(results).toContainEqual({
      path: "alias",
      outcome: "skipped-irregular",
    });
    expect(results).toContainEqual({ path: ".env", outcome: "linked" });
  });
});

describe("removeSecrets", () => {
  it("strips exactly the links placement owns, dangling ones included", async () => {
    const bare = layout();
    secret(bare.root, ".env");
    const gone = secret(bare.root, "config/local.json");
    await placeSecrets(exec, bare.root, bare.main);
    fs.rmSync(gone);
    fs.writeFileSync(path.join(bare.main, "keep.txt"), "real\n");
    fs.symlinkSync("keep.txt", path.join(bare.main, "alias.txt"));

    expect(removeSecrets(bare.root, bare.main).sort()).toEqual([
      ".env",
      "config/local.json",
    ]);
    expect(isLink(path.join(bare.main, ".env"))).toBe(false);
    expect(isLink(path.join(bare.main, "config/local.json"))).toBe(false);
    expect(isLink(path.join(bare.main, "alias.txt"))).toBe(true);
    // And placement puts them back.
    expect(await placeSecrets(exec, bare.root, bare.main)).toEqual([
      { path: ".env", outcome: "linked" },
    ]);
  });
});

function isLink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}
