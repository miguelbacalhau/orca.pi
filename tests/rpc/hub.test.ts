import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STOP_MS } from "../../src/workflows/orca/objective-host.ts";
import { sessionLock } from "../../src/workflows/orca/objective-owner.ts";
import { executorLock } from "../../src/workflows/orca/objective-store.ts";
import {
  alive,
  type HostFixture,
  hostFixture,
} from "../workflows/orca/host-fixture.ts";
import { type Child, startChild } from "./client.ts";

/**
 * A real hub: a Pi whose process holds objective sessions, which end with that
 * process and with nothing less. It is one over RPC, as Pi replaces and ends
 * sessions there as it does in the terminal.
 */
let f: HostFixture;
let pi: Child;
let key: string;
/** The process of the session it opened. */
let pid: number;
const wait = { interval: 10 };

beforeEach(async () => {
  f = await hostFixture();
  key = await f.objective("Two files", true);
  pi = startChild(f.bare.main, f.agentDir);
  await pi.prompt(`/host open ${key}`);
  pid = f.pid(key);
});
afterEach(async () => {
  pi.kill();
  await pi.exited;
  await vi.waitFor(() => expect(alive(pid)).toBe(false), wait);
  await f.cleanup();
});

/** The sessions the hub's host has, as its current code sees them. */
async function sessions() {
  await pi.prompt("/host list");
  return JSON.parse(pi.said().at(-1) as string);
}

describe("a hub", () => {
  it("keeps its sessions over /reload, /new, /resume and /fork, and ends them as it quits", async () => {
    const same = [{ key, generation: 1, state: "ready" }];
    await pi.prompt("Something to fork");
    await pi.until(() =>
      pi.records.some((r) => r.type === "agent_settled") ? true : undefined,
    );
    const { sessionFile } = await pi.request({ type: "get_state" });
    const { messages } = await pi.request({ type: "get_fork_messages" });
    await pi.prompt("/host listen");
    const replaced = [
      () => pi.prompt("/again"),
      () => pi.request({ type: "new_session" }),
      () => pi.request({ type: "switch_session", sessionPath: sessionFile }),
      () =>
        pi.request({
          type: "fork",
          entryId: (messages as { entryId: string }[])[0].entryId,
        }),
    ];
    for (const replace of replaced) {
      await replace();
      const heard = pi.said().length;
      await pi.prompt(`/host user ${key}`);
      expect(await sessions()).toEqual(same);
      // The session before is not told any more, and the one now can be.
      expect(
        pi
          .said()
          .slice(heard)
          .filter((line) => line.startsWith("heard")),
      ).toEqual([]);
      await pi.prompt("/host listen");
      expect(f.pid(key)).toBe(pid);
    }
    expect(alive(pid)).toBe(true);
    expect(pi.errors()).toEqual([]);
    expect(await pi.stop()).toBe(0);
    expect(alive(pid)).toBe(false);
  });

  it("quits at once with a build in a session, whose stop is recorded", async () => {
    await pi.prompt(`/host user ${key} /obj start`);
    expect(f.journal(key)).toContain("executor-started");
    const began = Date.now();
    expect(await pi.stop()).toBe(0);
    // What is asserted: no wait of the kind an ordinary stop allows.
    expect(Date.now() - began).toBeLessThan(STOP_MS / 2);
    // Gone with the hub, not some time after it.
    expect(alive(pid)).toBe(false);
    expect(f.journal(key).at(-1)).toBe("executor-stopped");
    const next = f.hub().open(key);
    await next.ready;
  });

  it("quits at once with a session that hangs and children that heed no TERM, and leaves what a crash leaves", async () => {
    await pi.prompt(`/host user ${key} /obj start`);
    const files = ["owned", "shell"].map((name) =>
      path.join(f.bare.main, "..", name),
    );
    await pi.prompt(`/host user ${key} /owned ${files[0]}`);
    await pi.prompt(
      `/host bash ${key} trap '' TERM; echo $$ > ${files[1]}; sleep 600`,
    );
    const children = await Promise.all(
      files.map((file) =>
        vi.waitFor(() => {
          const child = Number(fs.readFileSync(file, "utf8"));
          if (!child) throw new Error("no pid yet");
          return child;
        }, wait),
      ),
    );
    expect([pid, ...children].map(alive)).toEqual([true, true, true]);
    // The workflow of the phase it builds holds a lock of its own, once it runs.
    const lineages = path.join(
      f.repo.root,
      ".orca/pi/objectives",
      key,
      "loop/P1/1/workflow/lineages",
    );
    const owner = (lock: string): number =>
      JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).pid;
    const workflows = await vi.waitFor(() => {
      const found = fs
        .readdirSync(lineages)
        .map((lineage) => path.join(lineages, lineage, "owner"));
      expect(found.map(owner)).toEqual([pid]);
      return found;
    }, wait);
    // It hears nothing any more, a request to end least of all.
    process.kill(pid, "SIGSTOP");
    const began = Date.now();
    expect(await pi.stop()).toBe(0);
    expect(Date.now() - began).toBeLessThan(STOP_MS / 2);
    // Killed by the hub before it went: only their deaths may be under way.
    // The limit is what is asserted: the gate of one that the hub missed
    // would end it too, five seconds after its session.
    await vi.waitFor(
      () =>
        expect([pid, ...children].map(alive)).toEqual([false, false, false]),
      { ...wait, timeout: 2500 },
    );
    // Its build was cut off, as by a crash: the locks are a dead owner's,
    // taken over once they are stale, and the build goes on from the records.
    expect(f.journal(key).at(-1)).not.toBe("executor-stopped");
    for (const lock of [
      sessionLock(f.repo, key),
      executorLock(f.repo, key),
      ...workflows,
    ])
      f.expire(lock);
    const next = f.hub().open(key);
    await next.ready;
    const builds = () =>
      f.journal(key).filter((type) => type === "executor-started").length;
    expect(builds()).toBe(1);
    await next.fromUser("/obj start");
    // The build goes on where it was cut off: its workflow is the new
    // session's, which no error stopped.
    await vi.waitFor(() => {
      expect(builds()).toBe(2);
      // The lineage it had, or a new one where that had recorded no start.
      expect(
        fs
          .readdirSync(lineages)
          .map((lineage) => owner(path.join(lineages, lineage, "owner"))),
      ).toContain(f.pid(key));
    }, wait);
    expect(f.pid(key)).not.toBe(pid);
    expect(f.journal(key).at(-1)).not.toBe("executor-stopped");
  });

  it("that is killed leaves no session behind, and its build's stop is recorded", async () => {
    await pi.prompt(`/host user ${key} /obj start`);
    expect(f.journal(key)).toContain("executor-started");
    pi.kill();
    await pi.exited;
    await vi.waitFor(() => expect(alive(pid)).toBe(false), wait);
    expect(f.journal(key).at(-1)).toBe("executor-stopped");
    // It let go of its objective too: another hub opens it at once.
    const next = f.hub().open(key);
    await next.ready;
  });
});
