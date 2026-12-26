import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setupFile } from "../../../src/core/provision/api.ts";
import {
  healthPlace,
  liveStamp,
  readBoard,
  recordStamp,
} from "../../../src/workflows/orca/health-board.ts";
import {
  decide,
  fileSignal,
  healthDir,
  readMarks,
} from "../../../src/workflows/orca/health-store.ts";
import { fixture } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
async function setup() {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "orca-board-home-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  return { ...f, home, place: await healthPlace(f.pi, f.ctx.cwd, home) };
}

const STAMPED =
  "#!/usr/bin/env bash\n# fingerprint: abcdef1\n# inspected: -\ntrue\n";

describe("the health board", () => {
  it("is in the repository's storage, with Orca's entries under the home unless that is a checkout", async () => {
    const f = await setup();
    expect(f.place).toEqual({
      dir: healthDir(f.repo.storage),
      improvements: path.join(f.home, ".orca", "improvements"),
      repo: f.repo,
    });
    fs.mkdirSync(path.join(f.home, ".git"));
    const inside = await healthPlace(f.pi, f.ctx.cwd, f.home);
    expect(inside.improvements).toBe(inside.dir);
    // No layout, no repository: a place under the home, and no live issue.
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "orca-board-plain-"));
    cleanups.push(() => fs.rmSync(plain, { recursive: true, force: true }));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "orca-board-home-"));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const outside = await healthPlace(f.pi, plain, home);
    expect(outside.repo).toBeUndefined();
    expect(outside.dir.startsWith(path.join(home, ".orca", "health"))).toBe(
      true,
    );
    expect((await readBoard(f.pi, outside)).listing.items).toEqual([]);
  });

  it("opens a new repository with its live issues, and asks git nothing when it is handed the facts", async () => {
    const f = await setup();
    const exec = vi.spyOn(f.pi, "exec");
    expect(
      (await readBoard(f.pi, f.place)).listing.items.map((item) => item.title),
    ).toEqual([
      "No checks yet: a build cannot start",
      "No setup script yet: new worktrees get only the files git tracks",
    ]);
    // A script that says what it was derived from is compared with the trunk.
    fs.mkdirSync(path.dirname(setupFile(f.repo.root)), { recursive: true });
    fs.writeFileSync(setupFile(f.repo.root), STAMPED);
    const board = await readBoard(f.pi, f.place);
    expect(board.listing.items.map((item) => item.id)).toEqual([
      "checks",
      "setup",
    ]);
    expect(exec).toHaveBeenCalled();
    exec.mockClear();
    fileSignal(f.place.dir, { from: { kind: "orca" }, what: "a retry" });
    const again = await readBoard(f.pi, f.place, board.facts);
    expect(again.listing.items.map((item) => item.id)).toHaveLength(3);
    expect(exec).not.toHaveBeenCalled();
  });

  it("forgets the mark of a live issue that is fixed, and none when the facts cannot be read", async () => {
    const f = await setup();
    for (const [id, bound] of [
      ["setup", "absent"],
      ["lock:gone:executor", "legacy"],
    ])
      decide(f.place.dir, id, { state: "dismissed", bound }, new Date(0));
    decide(f.place.dir, "H-1", { state: "done" }, new Date(0));
    // Whatever git says is lost: nothing is known to be gone.
    const broken = {
      exec: async () => {
        throw new Error("git is gone");
      },
    };
    fs.writeFileSync(setupFile(f.repo.root), STAMPED);
    const failed = await readBoard(broken as never, f.place);
    expect(failed).toMatchObject({ failed: "git is gone" });
    expect(failed.facts).toBeUndefined();
    expect(failed.listing.items).toEqual([]);
    expect(readMarks(f.place.dir).size).toBe(3);
    fs.rmSync(setupFile(f.repo.root));
    await readBoard(f.pi, f.place);
    expect([...readMarks(f.place.dir).keys()].sort()).toEqual(["H-1", "setup"]);
  });

  it("has a stamp that moves with a record and one that moves with the setup files, by stats alone", async () => {
    const f = await setup();
    const records = recordStamp(f.place);
    const live = liveStamp(f.place);
    expect(recordStamp(f.place)).toBe(records);
    fileSignal(f.place.dir, { from: { kind: "orca" }, what: "a retry" });
    expect(recordStamp(f.place)).not.toBe(records);
    expect(liveStamp(f.place)).toBe(live);
    fs.writeFileSync(setupFile(f.repo.root), "true\n");
    expect(liveStamp(f.place)).not.toBe(live);
    expect(liveStamp({ ...f.place, repo: undefined })).toBe("");
  });
});
