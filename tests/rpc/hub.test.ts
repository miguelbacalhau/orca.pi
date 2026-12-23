import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
const wait = { timeout: 20000, interval: 10 };

beforeEach(async () => {
  f = await hostFixture();
  key = await f.objective("Two files", true);
  pi = startChild(f.bare.main, f.agentDir);
  await pi.prompt(`/host open ${key}`);
  pid = f.pid(key);
}, 60000);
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

describe("a hub", { timeout: 60000 }, () => {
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
