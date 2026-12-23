import { type ChildProcess, spawn } from "node:child_process";
import nodeFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireOwnership,
  BEAT_MS,
  holderOf,
  type Ownership,
  OwnershipUnavailable,
  probeOwnership,
} from "../../../src/core/execution/api.ts";
import {
  bootId,
  ownStart,
  startOf,
} from "../../../src/core/execution/identity.ts";
import { deadPid, plantLock } from "./fixture.ts";

const directories: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-ownership-"));
  directories.push(dir);
  return dir;
}
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of directories.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

/** A live process that is not this one. */
async function livePid(): Promise<number> {
  const child = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  children.push(child);
  await new Promise((resolve) => child.on("spawn", resolve));
  return child.pid as number;
}

describe("acquireOwnership", () => {
  it("installs a lock holding only owner.json, and releases it without leftovers", () => {
    const parent = temp();
    const dir = path.join(parent, "lock");
    const owner = acquireOwnership(dir);
    expect(fs.readdirSync(dir)).toEqual(["owner.json"]);
    const record = JSON.parse(
      fs.readFileSync(path.join(dir, "owner.json"), "utf8"),
    );
    expect(record).toMatchObject({
      v: 2,
      token: owner.token,
      pid: process.pid,
      start: ownStart(),
      boot: bootId(),
    });
    expect(owner.reclaimed).toBeUndefined();
    expect(probeOwnership(dir)).toMatchObject({
      verdict: "held",
      beating: true,
    });
    expect(() => acquireOwnership(dir)).toThrow(OwnershipUnavailable);
    owner.release();
    owner.release();
    expect(fs.readdirSync(parent)).toEqual([]);
    acquireOwnership(dir).release();
  });

  it("can be released again after a release that failed", () => {
    const parent = temp();
    const dir = path.join(parent, "lock");
    const owner = acquireOwnership(dir);
    fs.chmodSync(parent, 0o500);
    try {
      expect(() => owner.release()).toThrow();
    } finally {
      fs.chmodSync(parent, 0o700);
    }
    expect(probeOwnership(dir).verdict).toBe("held");
    owner.release();
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it("beats: a held lock's mtime advances", async () => {
    const dir = path.join(temp(), "lock");
    const owner = acquireOwnership(dir);
    const file = path.join(dir, "owner.json");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(file, old, old);
    await vi.waitFor(
      () =>
        expect(fs.statSync(file).mtimeMs).toBeGreaterThan(Date.now() - 5000),
      { timeout: BEAT_MS * 2, interval: 50 },
    );
    owner.release();
  });
});

describe("holderOf", () => {
  it("tells a dead owner from a live one while the lock still beats", async () => {
    const dir = path.join(temp(), "lock");
    expect(holderOf(dir)).toBeUndefined();
    const pid = await livePid();
    plantLock(dir, { pid, start: startOf(pid) }, 0);
    expect(holderOf(dir)).toEqual({
      owner: expect.objectContaining({ pid }),
    });
    fs.rmSync(dir, { recursive: true });
    plantLock(dir, { pid: await deadPid() }, 5000);
    const left = holderOf(dir)?.recoversIn;
    expect(left).toBeGreaterThan(9000);
    expect(left).toBeLessThanOrEqual(10_000);
    fs.rmSync(dir, { recursive: true });
    plantLock(dir, { pid: await deadPid() });
    expect(holderOf(dir)).toBeUndefined();
  });
});

describe("probeOwnership", () => {
  it("reads a missing lock as free and a lock without owner.json as legacy", () => {
    const dir = path.join(temp(), "lock");
    expect(probeOwnership(dir).verdict).toBe("free");
    fs.mkdirSync(dir);
    expect(probeOwnership(dir).verdict).toBe("legacy");
    fs.writeFileSync(path.join(dir, "owner.jsonl"), '{"type":"owner"}\n');
    expect(probeOwnership(dir).verdict).toBe("legacy");
    expect(() => acquireOwnership(dir)).toThrow("older Orca build");
  });

  it("never reads a lock with an owner record it cannot parse as legacy", () => {
    const dir = path.join(temp(), "lock");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "owner.json"), "{not json");
    expect(probeOwnership(dir)).toMatchObject({
      verdict: "held",
      reason: "its owner record cannot be read",
    });
    expect(() => acquireOwnership(dir)).toThrow("is held");
  });

  it("holds a fresh beat, whoever the owner was", async () => {
    const dir = path.join(temp(), "lock");
    plantLock(dir, { pid: await deadPid() }, 1000);
    expect(probeOwnership(dir)).toMatchObject({
      verdict: "held",
      beating: true,
    });
  });

  it("takes over a stale beat whose pid is gone, naming the previous owner", async () => {
    const dir = path.join(temp(), "lock");
    const pid = await deadPid();
    const token = plantLock(dir, { pid });
    expect(probeOwnership(dir)).toMatchObject({
      verdict: "stale",
      reason: `pid ${pid} is gone`,
      beating: false,
    });
    const owner = acquireOwnership(dir);
    expect(owner.reclaimed).toMatchObject({ token, pid });
    expect(probeOwnership(dir).owner?.token).toBe(owner.token);
    owner.release();
    expect(fs.readdirSync(path.dirname(dir))).toEqual([]);
  });

  it("never takes a stale beat whose pid is alive", async () => {
    const dir = path.join(temp(), "lock");
    const pid = await livePid();
    plantLock(dir, { pid, start: startOf(pid) });
    expect(probeOwnership(dir)).toMatchObject({
      verdict: "held",
      beating: false,
    });
    expect(probeOwnership(dir).reason).toMatch(/is alive but has not beaten/);
    expect(() => acquireOwnership(dir)).toThrow(OwnershipUnavailable);
  });

  it("reads a live pid with a different start as reused", async () => {
    const dir = path.join(temp(), "lock");
    const pid = await livePid();
    plantLock(dir, { pid, start: "Thu Jan  1 00:00:00 1970" });
    expect(probeOwnership(dir)).toMatchObject({
      verdict: "stale",
      reason: `pid ${pid} was reused`,
    });
  });

  it("reads a different boot as stale", async () => {
    const dir = path.join(temp(), "lock");
    plantLock(dir, { pid: await livePid(), boot: "another-boot" });
    expect(probeOwnership(dir)).toMatchObject({
      verdict: "stale",
      reason: "machine restarted",
    });
  });

  it("holds a live pid whose start was unreadable", async () => {
    const dir = path.join(temp(), "lock");
    plantLock(dir, { pid: await livePid(), start: null });
    expect(probeOwnership(dir).verdict).toBe("held");
  });
});

describe("the reclaim mutex", () => {
  it("does not block on a reclaimer that crashed inside it", async () => {
    const dir = path.join(temp(), "lock");
    const token = plantLock(dir, { pid: await deadPid() });
    fs.writeFileSync(
      `${dir}.reclaim-${token}-0.lock`,
      JSON.stringify({ pid: await deadPid(), start: null, boot: bootId() }),
    );
    const owner = acquireOwnership(dir);
    expect(owner.reclaimed?.token).toBe(token);
    owner.release();
    expect(fs.readdirSync(path.dirname(dir))).toEqual([]);
  });

  it("backs off while a live reclaimer holds it", async () => {
    const dir = path.join(temp(), "lock");
    const token = plantLock(dir, { pid: await deadPid() });
    const pid = await livePid();
    fs.writeFileSync(
      `${dir}.reclaim-${token}-0.lock`,
      JSON.stringify({ pid, start: startOf(pid), boot: bootId() }),
    );
    expect(() => acquireOwnership(dir)).toThrow(
      `being reclaimed by pid ${pid}`,
    );
    expect(probeOwnership(dir).owner?.token).toBe(token);
  });
});

describe("probing a lock that changes hands", () => {
  it("takes no lock that changes hands under it for an older build's, wherever that falls", () => {
    const dir = path.join(temp(), "lock");
    const { statSync, lstatSync, openSync, fstatSync, closeSync } = fs;
    // As on Linux, a directory has the inode of one that is gone, unless that
    // is still held open.
    const inodes = new Map<bigint, bigint>();
    const open = new Map<number, bigint>();
    const exact = { bigint: true } as const;
    const numbered = (stat: fs.BigIntStats) => {
      if (!stat.isDirectory()) return stat;
      if (!inodes.has(stat.ino)) {
        const held = new Set([...open.values()].map((ino) => inodes.get(ino)));
        inodes.set(stat.ino, held.has(1n) ? 2n : 1n);
      }
      return Object.assign(stat, { ino: inodes.get(stat.ino) });
    };
    /** Runs before each call of the probe's. */
    let step: (() => void) | undefined;
    const stepped =
      <A extends unknown[], R>(call: (...args: A) => R) =>
      (...args: A): R => {
        const act = step;
        step = undefined;
        act?.();
        step = act;
        return call(...args);
      };
    Object.assign(nodeFs, {
      statSync: stepped(statSync),
      lstatSync: stepped((file: string) => numbered(lstatSync(file, exact))),
      fstatSync: stepped((fd: number, options?: typeof exact) =>
        options ? numbered(fstatSync(fd, exact)) : fstatSync(fd),
      ),
      openSync: stepped((...args: Parameters<typeof openSync>) => {
        const fd = openSync(...args);
        const { ino } = fstatSync(fd, exact);
        if (args[0] === dir) {
          if (!inodes.has(ino)) inodes.set(ino, 1n);
          open.set(fd, ino);
        }
        return fd;
      }),
      closeSync: (fd: number) => {
        open.delete(fd);
        closeSync(fd);
      },
    });
    syncBuiltinESMExports();
    try {
      const verdicts = new Set<string>();
      // One comes, goes, and another comes: 0 is before the probe.
      for (let came = 0; came <= 8; came++)
        for (let gone = Math.max(came, 1); gone <= 8; gone++)
          for (let taken = gone; taken <= 8; taken++) {
            inodes.clear();
            const locks: Ownership[] = [];
            const take = () => locks.push(acquireOwnership(dir));
            let count = 0;
            if (came === 0) take();
            step = () => {
              count += 1;
              if (count === came) take();
              if (count === gone) locks[0].release();
              if (count === taken) take();
            };
            verdicts.add(probeOwnership(dir).verdict);
            step = undefined;
            for (const lock of locks) lock.release();
          }
      expect([...verdicts].sort()).toEqual(["free", "held"]);
    } finally {
      const real = { statSync, lstatSync, openSync, fstatSync, closeSync };
      Object.assign(nodeFs, real);
      syncBuiltinESMExports();
    }
  });
});

/** Runs `script` in a fresh bun process, resolving with its trimmed stdout. */
function bun(script: string, env: NodeJS.ProcessEnv = process.env) {
  const child = spawn("bun", ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  children.push(child);
  let out = "";
  child.stdout.on("data", (data) => {
    out += data;
  });
  return new Promise<string>((resolve) =>
    child.on("close", () => resolve(out.trim())),
  );
}
const api = JSON.stringify(path.resolve("src/core/execution/api.ts"));
const identity = JSON.stringify(path.resolve("src/core/execution/identity.ts"));

describe("across processes", () => {
  it("lets exactly one of three racing reclaimers take a stale lock", async () => {
    const dir = path.join(temp(), "lock");
    const start = path.join(path.dirname(dir), "start");
    const token = plantLock(dir, { pid: await deadPid() });
    const script = `import * as fs from "node:fs";
      import { acquireOwnership } from ${api};
      while (!fs.existsSync(${JSON.stringify(start)})) await new Promise((r) => setTimeout(r, 5));
      try {
        const owner = acquireOwnership(${JSON.stringify(dir)});
        console.log("won " + owner.token + " " + owner.reclaimed?.token);
      } catch (error) {
        console.log(error.name);
      }`;
    const racers = [bun(script), bun(script), bun(script)];
    // Every racer is polling before the start.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    fs.writeFileSync(start, "");
    const results = await Promise.all(racers);
    const winners = results.filter((result) => result.startsWith("won "));
    expect(winners).toHaveLength(1);
    expect(
      results.filter((result) => result === "OwnershipUnavailable"),
    ).toHaveLength(2);
    // The winner may have found the lock free after a loser moved the stale
    // one aside, and then names no previous owner.
    const [, winner, reclaimed] = winners[0].split(" ");
    expect(["undefined", token]).toContain(reclaimed);
    expect(probeOwnership(dir).owner?.token).toBe(winner);
    expect(
      fs.readdirSync(path.dirname(dir)).filter((name) => name !== "start"),
    ).toEqual(["lock"]);
  }, 30_000);

  it("never shows the lock without its owner record", async () => {
    const dir = path.join(temp(), "lock");
    const done = bun(`import { acquireOwnership } from ${api};
      for (let i = 0; i < 300; i++) acquireOwnership(${JSON.stringify(dir)}).release();
      console.log("done");`);
    let finished = false;
    void done.then(() => {
      finished = true;
    });
    const verdicts = new Set<string>();
    while (!finished) {
      verdicts.add(probeOwnership(dir).verdict);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await done).toBe("done");
    expect(verdicts.has("legacy")).toBe(false);
  }, 30_000);

  it("reads the same start whatever the reader's time zone", async () => {
    const pid = await livePid();
    const read = `import { startOf } from ${identity}; console.log(startOf(${pid}));`;
    const [tokyo, utc] = await Promise.all([
      bun(read, { ...process.env, TZ: "Asia/Tokyo" }),
      bun(read, { ...process.env, TZ: "UTC" }),
    ]);
    expect(tokyo).not.toBe("null");
    expect(tokyo).toBe(utc);
    expect(tokyo).toBe(startOf(pid));
  }, 30_000);
});
