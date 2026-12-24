import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  Awake,
  type AwakeDeps,
  restful,
} from "../../../src/workflows/orca/awake.ts";
import { LONGEST_PAUSE_MS } from "../../../src/workflows/orca/outage.ts";

/** A machine whose `caffeinate` is a fake: no process starts, nothing sleeps. */
function machine(platform: NodeJS.Platform = "darwin") {
  const started: Array<
    EventEmitter & { args: string[]; kill: ReturnType<typeof vi.fn> }
  > = [];
  const spawn = vi.fn((command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      args: [command, ...args],
      kill: vi.fn(() => true),
      unref: vi.fn(),
    });
    started.push(child);
    return child as unknown as ReturnType<AwakeDeps["spawn"]>;
  });
  const awake = new Awake({ platform, pid: 4242, spawn });
  /** The ones that run. */
  const running = () => started.filter((child) => !child.kill.mock.calls[0]);
  return { awake, started, spawn, running };
}

describe("keeping the machine awake", () => {
  it("runs one caffeinate bound to this process while any build holds it", () => {
    const m = machine();
    expect(m.spawn).not.toHaveBeenCalled();
    const first = m.awake.hold();
    expect(m.started.map((child) => child.args)).toEqual([
      ["/usr/bin/caffeinate", "-i", "-w", "4242"],
    ]);
    const second = m.awake.hold();
    expect(m.spawn).toHaveBeenCalledOnce();
    first();
    // Letting go twice counts once: the other build still works.
    first();
    expect(m.running()).toHaveLength(1);
    second();
    expect(m.running()).toHaveLength(0);
    expect(m.started[0]?.kill).toHaveBeenCalledOnce();
    m.awake.hold();
    expect(m.spawn).toHaveBeenCalledTimes(2);
  });

  it("lets the machine sleep through a wait, unless another build works", async () => {
    const m = machine();
    const let1 = m.awake.hold();
    let over = () => {};
    const waiting = m.awake.rest(
      () =>
        new Promise<string>((resolve) => {
          over = () => resolve("waited");
        }),
    );
    expect(m.running()).toHaveLength(0);
    const let2 = m.awake.hold();
    expect(m.running()).toHaveLength(1);
    over();
    expect(await waiting).toBe("waited");
    expect(m.spawn).toHaveBeenCalledTimes(2);
    let2();
    // The one that waited works again.
    expect(m.running()).toHaveLength(1);
    // A wait that fails gives the hold back too.
    await expect(
      m.awake.rest(async () => {
        expect(m.running()).toHaveLength(0);
        throw new Error("stopped");
      }),
    ).rejects.toThrow("stopped");
    expect(m.running()).toHaveLength(1);
    let1();
    expect(m.running()).toHaveLength(0);
    // Whoever holds nothing takes nothing from the others.
    const other = m.awake.hold();
    let1();
    expect(m.running()).toHaveLength(1);
    other();
    await m.awake.rest(async () => {});
    expect(m.running()).toHaveLength(0);
    const held = m.spawn.mock.calls.length;
    m.awake.hold();
    expect(m.spawn).toHaveBeenCalledTimes(held + 1);
  });

  it("rests only through a pause as long as an outage's get", async () => {
    const m = machine();
    m.awake.hold();
    const during: number[] = [];
    const pause = restful(async (ms) => {
      during.push(m.running().length);
      expect(ms).toBeGreaterThan(0);
    }, m.awake);
    const signal = new AbortController().signal;
    await pause(LONGEST_PAUSE_MS - 1, signal);
    await pause(LONGEST_PAUSE_MS, signal);
    expect(during).toEqual([1, 0]);
    expect(m.running()).toHaveLength(1);
  });

  it("starts it again once it failed or was ended, and does nothing where there is none", () => {
    const m = machine();
    const first = m.awake.hold();
    m.started[0]?.emit("error", new Error("spawn ENOENT"));
    // Held all along: the next build to begin brings it back.
    const second = m.awake.hold();
    expect(m.spawn).toHaveBeenCalledTimes(2);
    m.started[1]?.emit("exit", 0);
    // As does whatever changes who holds it, while somebody still does.
    first();
    expect(m.spawn).toHaveBeenCalledTimes(3);
    second();
    // Only the one that ran is ended.
    expect(m.started.map((child) => child.kill.mock.calls.length)).toEqual([
      0, 0, 1,
    ]);

    const throws = new Awake({
      platform: "darwin",
      pid: 1,
      spawn: () => {
        throw new Error("no such file");
      },
    });
    expect(() => throws.hold()()).not.toThrow();

    const linux = machine("linux");
    linux.awake.hold()();
    expect(linux.spawn).not.toHaveBeenCalled();
  });
});
