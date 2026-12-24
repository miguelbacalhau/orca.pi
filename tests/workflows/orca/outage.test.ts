import { afterEach, describe, expect, it, vi } from "vitest";

/** The clocks, and what a second of a timer's does to each of them. */
const clock = { day: 0, own: 0, sleep: 0 };
const waited: number[] = [];
vi.mock("node:timers/promises", () => ({
  setTimeout: async (
    ms: number,
    _value: unknown,
    { signal }: { signal: AbortSignal },
  ) => {
    signal.throwIfAborted();
    waited.push(ms);
    clock.own += ms;
    clock.day += ms + clock.sleep;
    clock.sleep = 0;
  },
}));
const { awake, outageOf, outagePause, pause } = await import(
  "../../../src/workflows/orca/outage.ts"
);

afterEach(() => {
  vi.restoreAllMocks();
  waited.length = 0;
});

function clocks() {
  Object.assign(clock, { day: 1_000_000, own: 0, sleep: 0 });
  vi.spyOn(Date, "now").mockImplementation(() => clock.day);
  vi.spyOn(performance, "now").mockImplementation(() => clock.own);
}
const total = () => waited.reduce((sum, ms) => sum + ms, 0);

describe("the pause before a provider is asked again", () => {
  it("grows from seconds to some minutes, and no further", () => {
    expect([0, 1, 2, 3, 4, 5, 5000].map((n) => outagePause(n) / 1000)).toEqual([
      15, 30, 60, 120, 240, 300, 300,
    ]);
  });

  it("lasts as long as it says", async () => {
    clocks();
    await pause(2500, new AbortController().signal);
    expect(waited).toEqual([1000, 1000, 500]);
  });

  it("ends right after a sleep that outlasted it, and is not prolonged by a clock set back", async () => {
    clocks();
    clock.sleep = 14 * 3600_000;
    await pause(300_000, new AbortController().signal);
    expect(total()).toBe(1000);
    waited.length = 0;
    clock.sleep = -3600_000;
    await pause(5000, new AbortController().signal);
    expect(total()).toBe(5000);
  });

  it("lasts as long awake where a sleep is not to spend it", async () => {
    clocks();
    clock.sleep = 14 * 3600_000;
    await awake(2500, new AbortController().signal);
    expect(waited).toEqual([1000, 1000, 500]);
    await expect(
      awake(1000, AbortSignal.abort(new Error("Stopped"))),
    ).rejects.toThrow("Stopped");
  });

  it("rejects once it is aborted", async () => {
    clocks();
    const stop = new AbortController();
    stop.abort();
    await expect(pause(5000, stop.signal)).rejects.toThrow(/abort/i);
    expect(waited).toEqual([]);
  });
});

describe("what a journal says of an outage", () => {
  const entry = (type: string, data: unknown = {}) => ({
    ...{ version: 0 as never, at: "" },
    ...{ type, data },
  });
  const wait = (from: number, to: number) => ({
    since: new Date(from).toISOString(),
    until: new Date(to).toISOString(),
  });

  it("is the last wait, until it ends or anything else begins", () => {
    clocks();
    const now = clock.day;
    const waits = entry("outage", { id: "P1", ...wait(now - 9000, now + 1) });
    expect(outageOf([entry("stage"), waits, entry("partial-work")])).toEqual(
      wait(now - 9000, now + 1),
    );
    expect(outageOf([waits, entry("stage")])).toBeUndefined();
    // A resume asks at once.
    expect(outageOf([waits, entry("workflow")])).toBeUndefined();
    clock.day += 1;
    expect(outageOf([waits])).toBeUndefined();
    expect(outageOf([])).toBeUndefined();
  });
});
