import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  keepReplaced,
  pruneReplaced,
  REPLACED_KEPT,
  readInstalled,
  recordInstalled,
  replacedDirectory,
  setupRecord,
} from "../../../src/workflows/orca/installed.ts";
import { storageOf } from "../../../src/workflows/orca/store.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});
function root(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-installed-"));
  made.push(dir);
  return dir;
}
const file = (dir: string) =>
  path.join(storageOf(dir), "doctor", "installed-setup.json");

const script = (stamp: string, body: string) =>
  `#!/usr/bin/env bash\n# orca setup\n# derived-from: -\n# fingerprint: ${stamp}\n# inspected: -\n# verified: 2026-12-28 rc=0\n\n${body}`;
const both = (text: string) => ({ stamped: text, proposed: text });

describe("the record of what Orca installed", () => {
  it("holds what was put in place, and nothing while that is being done", async () => {
    const dir = root();
    const first = script("aaaaaaa", "one\n");
    const second = script("bbbbbbb", "two\n");
    await recordInstalled(dir, "setup", both, async (placing) =>
      placing(first),
    );
    expect(readInstalled(dir, "setup")).toEqual(both(first));
    // The other file has a record of its own.
    expect(readInstalled(dir, "checks")).toBeUndefined();
    // A crash right after the file was replaced leaves none, and never the
    // record of the file before, by which the new one would read as edited.
    let during: unknown = "unread";
    await recordInstalled(dir, "setup", both, async (placing) => {
      placing(second);
      during = readInstalled(dir, "setup");
    });
    expect(during).toBeUndefined();
    expect(readInstalled(dir, "setup")).toEqual(both(second));
    // An install that was refused, before or at the last step, changes nothing.
    for (const placed of [false, true])
      await expect(
        recordInstalled(dir, "setup", both, async (placing) => {
          if (placed) placing(first);
          throw new Error("refused");
        }),
      ).rejects.toThrow("refused");
    expect(readInstalled(dir, "setup")).toEqual(both(second));
  });

  it("is none when it does not read, or is of another version", async () => {
    const dir = root();
    await recordInstalled(dir, "setup", both, async (placing) =>
      placing(script("aaaaaaa", "one\n")),
    );
    const record = JSON.parse(fs.readFileSync(file(dir), "utf8"));
    for (const other of [
      "{",
      JSON.stringify({ ...record, version: 0 }),
      JSON.stringify({ version: record.version }),
    ]) {
      fs.writeFileSync(file(dir), other);
      expect(readInstalled(dir, "setup")).toBeUndefined();
    }
  });

  it("gives the proposed script only for the script it belongs to", async () => {
    const dir = root();
    const installed = script("aaaaaaa", "# first\none\n");
    expect(setupRecord(dir, installed)?.proposed).toBeUndefined();
    await recordInstalled(dir, "setup", both, async (placing) =>
      placing(installed),
    );
    expect(setupRecord(dir, installed)?.proposed).toBe(installed);
    // Edited: still the same install.
    expect(setupRecord(dir, `${installed}mine\n`)?.proposed).toBe(installed);
    // Another install, one of the plugin's with the very same provenance
    // under other words, and a script without any.
    for (const other of [
      script("bbbbbbb", "one\n"),
      installed.replace("# orca setup", "# orca setup, by the plugin"),
      "one\n",
    ])
      expect(setupRecord(dir, other)?.proposed).toBeUndefined();
    // Of a kept script whose proposal nobody knows, the stamp alone is known.
    await recordInstalled(
      dir,
      "setup",
      (text) => ({ stamped: text }),
      async (placing) => placing(installed),
    );
    expect(readInstalled(dir, "setup")).toEqual({ stamped: installed });
    expect(setupRecord(dir, installed)?.proposed).toBeUndefined();
  });
});

describe("the files an install replaced", () => {
  it("are kept, the newest ten of each kind", () => {
    const dir = root();
    const from = path.join(dir, "checks.json");
    const kept = replacedDirectory(dir);
    fs.mkdirSync(kept, { recursive: true });
    // From a clock that ran ahead: the copy just made is no older for it.
    for (let i = 0; i < REPLACED_KEPT + 2; i++)
      fs.writeFileSync(
        path.join(kept, `setup-99990101-00000${i % 10}-${i}`),
        "",
      );
    let copy = "";
    for (let i = 0; i < REPLACED_KEPT + 2; i++) {
      fs.writeFileSync(from, `${i}\n`);
      copy = keepReplaced(dir, "checks", from);
      pruneReplaced(dir, "checks", copy);
      expect(fs.readFileSync(copy, "utf8")).toBe(`${i}\n`);
    }
    const names = () => fs.readdirSync(kept);
    expect(
      names().filter((name) => /^checks-.*\.json$/.test(name)),
    ).toHaveLength(REPLACED_KEPT);
    expect(names().filter((name) => name.startsWith("setup-"))).toHaveLength(
      REPLACED_KEPT + 2,
    );
    copy = keepReplaced(dir, "setup", from);
    pruneReplaced(dir, "setup", copy);
    expect(names()).toContain(path.basename(copy));
    expect(names().filter((name) => name.startsWith("setup-"))).toHaveLength(
      REPLACED_KEPT,
    );
  });
});
