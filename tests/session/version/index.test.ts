import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Exec } from "../../../src/core/execution/api.ts";
import { VERSION_STATUS } from "../../../src/core/footer/api.ts";
import {
  describeVersion,
  hasCommit,
  loadedVersion,
  runningVersion,
  versionLabel,
  versionLine,
} from "../../../src/session/version/api.ts";
import wireVersion from "../../../src/session/version/index.ts";
import { readVersion } from "../../../src/session/version/read.ts";
import { git, exec as real } from "../../core/worktree/fixture.ts";

/** An `Exec` that answers each git call from `answers`, by its first argument after `-C <dir>`. */
function scripted(answers: Record<string, string | Error | number>) {
  const calls: string[][] = [];
  const exec: Exec = {
    exec: async (_command, args) => {
      calls.push(args);
      const answer = answers[args[2] ?? ""];
      if (answer instanceof Error) throw answer;
      if (typeof answer !== "string")
        return {
          stdout: "",
          stderr: "",
          code: answer ?? 1,
          killed: false,
          truncated: false,
        };
      return {
        stdout: answer,
        stderr: "",
        code: 0,
        killed: false,
        truncated: false,
      };
    },
  };
  return { exec, calls };
}

let root: string;
let clone: string;

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "version-")));
  clone = path.join(root, "clone");
  fs.mkdirSync(clone);
  fs.writeFileSync(
    path.join(clone, "package.json"),
    JSON.stringify({ name: "orca.pi", version: "9.8.7" }),
  );
  git(clone, "init", "-q");
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "one");
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("which Orca runs", () => {
  it("reads the commit of a clone, and marks one whose tracked files changed", async () => {
    const head = git(clone, "rev-parse", "HEAD");
    const date = git(clone, "log", "-1", "--format=%cs");
    expect(date).toMatch(/^\d{4}-\d\d-\d\d$/);
    const clean = await readVersion(real, clone);
    expect(clean).toEqual({
      root: clone,
      release: "9.8.7",
      commit: head.slice(0, 7),
      date,
      dirty: false,
    });
    expect(versionLabel(clean)).toBe(clean.commit);
    expect(describeVersion(clean)).toBe(
      `Orca: ${clean.commit} of ${date} (${clone})`,
    );
    expect(versionLine(clean)).toBe(
      `Orca ${clean.commit} of ${date} · ${clone}`,
    );

    // A file git does not track is none of the code that runs.
    fs.writeFileSync(path.join(clone, "notes.txt"), "mine");
    expect((await readVersion(real, clone)).dirty).toBe(false);
    // Through a link, as `.pi/extensions` reaches it, it is the same place.
    fs.symlinkSync(clone, path.join(root, "link"));
    expect((await readVersion(real, path.join(root, "link"))).root).toBe(clone);

    fs.appendFileSync(path.join(clone, "package.json"), "\n");
    const dirty = await readVersion(real, clone);
    expect(versionLabel(dirty)).toBe(`${clean.commit}+`);
    expect(describeVersion(dirty)).toBe(
      `Orca: ${clean.commit} of ${date}, with uncommitted changes (${clone})`,
    );
  });

  it("says whether a commit is one the running Orca came after, and no where git does not", async () => {
    const version = await readVersion(real, clone);
    const first = git(clone, "rev-parse", "--short=7", "HEAD");
    git(clone, "commit", "-q", "--allow-empty", "-m", "two");
    expect(await hasCommit(real, version, first)).toBe(true);
    // The checkout was updated under the Orca that runs: what the newer one
    // reports does not come from an older one.
    const newer = git(clone, "rev-parse", "--short=7", "HEAD");
    expect(await hasCommit(real, version, newer)).toBe(false);
    // One it does not know, one that is no commit, and a git that fails.
    expect(await hasCommit(real, version, "0123abc")).toBe(false);
    expect(await hasCommit(real, version, "HEAD; rm -rf /")).toBe(false);
    expect(
      await hasCommit(
        scripted({ "merge-base": new Error("spawn git ENOENT") }).exec,
        version,
        first,
      ),
    ).toBe(false);
    // An Orca that is no checkout has no history to look in.
    expect(await hasCommit(real, { root: clone, dirty: false }, first)).toBe(
      false,
    );
    git(clone, "reset", "-q", "--hard", first);
  });

  it("takes no commit from a repository the copy merely lies in", async () => {
    const copy = path.join(clone, "node_modules", "orca.pi");
    fs.mkdirSync(copy, { recursive: true });
    fs.writeFileSync(
      path.join(copy, "package.json"),
      JSON.stringify({ version: "1.2.3" }),
    );
    const version = await readVersion(real, copy);
    expect(version).toEqual({ root: copy, release: "1.2.3", dirty: false });
    expect(versionLabel(version)).toBe("1.2.3");
    expect(describeVersion(version)).toBe(
      `Orca: 1.2.3, commit unknown (${copy})`,
    );
  });

  it("says what it can when git fails, hangs or is missing, and never throws", async () => {
    const bare = path.join(root, "bare");
    fs.mkdirSync(bare);
    const none = await readVersion(
      scripted({ "rev-parse": new Error("spawn git ENOENT") }).exec,
      bare,
    );
    expect(none).toEqual({ root: bare, dirty: false });
    expect(versionLabel(none)).toBe("unknown");
    expect(describeVersion(none)).toBe(
      `Orca: unknown version, commit unknown (${bare})`,
    );

    // The commit read and the status did not: the commit stands, unmarked.
    const half = scripted({
      "rev-parse": `${bare}\n`,
      log: "1a2b3c4\n2026-01-02\n",
      status: 128,
    });
    expect(await readVersion(half.exec, bare)).toEqual({
      root: bare,
      commit: "1a2b3c4",
      date: "2026-01-02",
      dirty: false,
    });
    expect(half.calls.map((args) => args.slice(0, 2))).toEqual(
      half.calls.map(() => ["-C", bare]),
    );
    const unborn = scripted({ "rev-parse": `${bare}\n`, log: 128, status: "" });
    expect(await readVersion(unborn.exec, bare)).toEqual({
      root: bare,
      dirty: false,
    });
  });

  it("reads this checkout once per load, and says it in each session as a status", async () => {
    const exec = vi.fn(real.exec);
    const pi = { exec, on: vi.fn() };
    wireVersion(pi as unknown as ExtensionAPI);
    const start = pi.on.mock.calls.find(
      ([event]) => event === "session_start",
    )?.[1] as (event: object, ctx: ExtensionContext) => void;
    const session = () => {
      const setStatus = vi.fn();
      return { setStatus, ctx: { ui: { setStatus } } as never };
    };
    const first = session();
    start({}, first.ctx);
    const version = await runningVersion(pi);
    // A frame takes it without waiting, once it was read.
    expect(loadedVersion()).toBe(version);
    expect(version.root).toBe(fs.realpathSync(path.resolve(".")));
    expect(version.release).toBe(
      JSON.parse(fs.readFileSync("package.json", "utf8")).version,
    );
    await vi.waitFor(() =>
      expect(first.setStatus).toHaveBeenCalledWith(
        VERSION_STATUS,
        `orca ${versionLabel(version)}`,
      ),
    );
    const asked = exec.mock.calls.length;
    expect(asked).toBeGreaterThan(0);

    // The next session of this load asks git nothing, and one that was
    // replaced before the answer came is told nothing.
    const replaced = session();
    const second = session();
    start({}, replaced.ctx);
    start({}, second.ctx);
    await vi.waitFor(() => expect(second.setStatus).toHaveBeenCalledOnce());
    expect(replaced.setStatus).not.toHaveBeenCalled();
    expect(exec.mock.calls.length).toBe(asked);
  });
});
