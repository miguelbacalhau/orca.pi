import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import {
  type HealthAnswer,
  HealthRunner,
  LIMIT_MS,
  lostPill,
  type OpenEntry,
  type Pill,
  type RunnerDeps,
  resultPill,
  takenPill,
  titleOf,
} from "../../../src/workflows/orca/health-runner.ts";
import {
  fileSignal,
  readEntries,
  readSignal,
  readSignals,
  type Signal,
  validatorLock,
  writeEntry,
} from "../../../src/workflows/orca/health-store.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

const answer = (overrides: Partial<HealthAnswer> = {}): HealthAnswer => ({
  verdict: "confirmed",
  owner: "orca",
  title: "A sleep counts as a failed retry",
  cause: "The retry counts a sleep as a failure (runtime.ts)",
  improvement: "Do not count it",
  size: "small",
  evidence: ["events.jsonl: outage"],
  confidence: 0.9,
  guess: "no",
  same_as: "",
  fix: "none",
  ...overrides,
});
const from = { kind: "session" as const, session: "s1" };

/** A validator the test answers by hand, one call at a time. */
function setup(overrides: Partial<RunnerDeps> = {}, oneDirectory = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-health-run-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "health");
  // A home that is a checkout keeps Orca's entries with the project's.
  const improvements = oneDirectory ? dir : path.join(root, "improvements");
  const pills: Pill[] = [];
  const calls: {
    signal: Signal;
    open: OpenEntry[];
    abort: AbortSignal;
    resolve(value: unknown): void;
    reject(error: unknown): void;
  }[] = [];
  let building = false;
  const deps: RunnerDeps = {
    dir,
    improvements,
    orca: "0.1.1 abc1234",
    repository: "/repo",
    validate: (signal, open, abort) =>
      new Promise((resolve, reject) => {
        calls.push({ signal, open, abort, resolve, reject });
        abort.addEventListener("abort", () =>
          reject(new DOMException("Agent cancelled", "AbortError")),
        );
      }),
    building: () => building,
    say: (pill) => {
      pills.push(pill);
      return true;
    },
    ...overrides,
  };
  const start = () => {
    const runner = new HealthRunner(deps);
    cleanups.push(() => runner.stop());
    return runner;
  };
  /** Looks, and lets what the look began settle. */
  const look = async (runner: HealthRunner) => {
    runner.tick();
    await vi.advanceTimersByTimeAsync(0);
  };
  return {
    dir,
    improvements,
    pills,
    calls,
    start,
    look,
    setBuilding: (value: boolean) => {
      building = value;
    },
    signal: (what = "the build stopped overnight", more = {}) =>
      fileSignal(dir, { from, what, ...more }),
    headlines: () => pills.map((pill) => pill.text.split("\n")[0]),
  };
}

describe("health runner", () => {
  it("keeps on the entry that the validator found the setup or the checks at fault, and never changes what fixes one", async () => {
    vi.useFakeTimers();
    const f = setup();
    const runner = f.start();
    f.signal("the setup failed in a new worktree");
    await f.look(runner);
    f.calls[0].resolve(answer({ owner: "project", fix: "setup" }));
    await f.look(runner);
    f.signal("the registry was out of reach");
    await f.look(runner);
    f.calls[1].resolve(answer({ owner: "environment", fix: "none" }));
    await f.look(runner);
    const entries = readEntries(f.dir);
    const project = entries.find(({ about }) => about === "project");
    const environment = entries.find(({ about }) => about === "environment");
    expect(entries).toHaveLength(2);
    expect([project?.fix, environment?.fix]).toEqual(["setup", undefined]);
    // A later signal of the same cause, whose validator names the fix.
    f.signal("the registry failed again, by the script");
    await f.look(runner);
    f.calls[2].resolve(
      answer({
        owner: "project",
        same_as: environment?.id ?? "",
        fix: "setup",
      }),
    );
    await f.look(runner);
    // What fixes an entry is what a screen showed of it: the signal is not
    // merged into it, and has an entry of its own that says the fix.
    const after = readEntries(f.dir);
    expect(after.find(({ id }) => id === environment?.id)).toEqual(environment);
    expect(after).toHaveLength(3);
    // Told from the two before by its id: one second holds all three.
    expect(
      after.find(({ id }) => id !== project?.id && id !== environment?.id),
    ).toMatchObject({ fix: "setup", seen: [{}] });
    // One that names the fix the entry has is merged as ever.
    f.signal("the setup failed once more");
    await f.look(runner);
    f.calls[3].resolve(
      answer({ owner: "project", same_as: project?.id ?? "", fix: "setup" }),
    );
    await f.look(runner);
    expect(readEntries(f.dir)).toHaveLength(3);
    expect(
      readEntries(f.dir).find(({ id }) => id === project?.id),
    ).toMatchObject({ fix: "setup", seen: [{}, {}] });
  });

  it("keeps the fix a later validation names where Orca's entries are kept with the project's", async () => {
    vi.useFakeTimers();
    const f = setup({}, true);
    const runner = f.start();
    f.signal("the registry was out of reach");
    await f.look(runner);
    f.calls[0].resolve(answer({ owner: "project", fix: "none" }));
    await f.look(runner);
    const [entry] = readEntries(f.dir);
    f.signal("it failed again, by the script");
    await f.look(runner);
    f.calls[1].resolve(
      answer({ owner: "project", same_as: entry.id, fix: "setup" }),
    );
    await f.look(runner);
    const entries = readEntries(f.dir);
    expect(entries).toHaveLength(2);
    expect(entries.find(({ id }) => id === entry.id)).toEqual(entry);
    expect(entries.find(({ id }) => id !== entry.id)).toMatchObject({
      fix: "setup",
      seen: [{}],
    });
  });

  it("validates a signal at once, logs the confirmed problem about Orca under the home, and says both once", async () => {
    vi.useFakeTimers();
    const f = setup();
    const runner = f.start();
    const signal = f.signal("the build stopped overnight", {
      objective: "20260102-100000-two-files",
      guess: "the provider was down",
    });
    await f.look(runner);
    expect(runner.holds).toBe(true);
    expect(runner.validating).toBe(signal.id);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].open).toEqual([]);
    expect(f.headlines()).toEqual([
      "Checking a possible problem in the background",
    ]);
    // What the row says until it is opened is the headline alone.
    expect(f.pills[0]).toMatchObject({
      closed: "Checking a possible problem in the background",
      text: "Checking a possible problem in the background\nNoticed by the conversation in 20260102-100000-two-files: the build stopped overnight",
    });
    // A look while it runs begins nothing and repeats nothing.
    await f.look(runner);
    expect(f.calls).toHaveLength(1);
    f.calls[0].resolve(answer());
    await f.look(runner);
    const [entry] = readEntries(f.improvements);
    expect(readEntries(f.dir)).toEqual([]);
    expect(entry).toMatchObject({
      about: "orca",
      orca: "0.1.1 abc1234",
      repository: "/repo",
      objective: "20260102-100000-two-files",
      seen: [{ guess: "the provider was down", guessHeld: "no" }],
    });
    expect(readSignal(f.dir, signal.id)).toMatchObject({
      result: { verdict: "confirmed", entry: entry.id },
      told: { taken: expect.any(String), result: expect.any(String) },
    });
    await f.look(runner);
    expect(entry.title).toBe("A sleep counts as a failed retry");
    // The title and the command: no path, and nothing of the model's long text.
    expect(f.headlines()).toEqual([
      "Checking a possible problem in the background",
      `Problem found in Orca itself: A sleep counts as a failed retry · /orca doctor ${entry.id}`,
    ]);
    expect(f.pills[1]).toMatchObject({
      level: "warning",
      closed: f.headlines()[1],
    });
    expect(f.pills[1].text).toContain(
      "What goes wrong: The retry counts a sleep as a failure (runtime.ts)",
    );
    expect(f.pills[1].text).toContain(
      "Suggested change (small): Do not count it",
    );
    // The folder, once: the file in it has the id the headline names.
    expect(f.pills[1].text).toMatch(
      new RegExp(`\\nSaved in ${path.join(f.improvements, "entries")}$`),
    );
    expect(f.pills[1].text.split(entry.id)).toHaveLength(2);
    expect(runner.validating).toBeUndefined();
  });

  it("keeps a project's problem with the project, and a false alarm out of the entries", async () => {
    vi.useFakeTimers();
    const f = setup();
    const runner = f.start();
    const real = f.signal("a check cannot pass");
    await vi.advanceTimersByTimeAsync(1);
    const alarm = f.signal("a check never ran");
    await f.look(runner);
    f.calls[0].resolve(answer({ owner: "project", guess: "no_guess" }));
    await f.look(runner);
    // One at a time: the second begins once the first is recorded.
    expect(f.calls).toHaveLength(2);
    f.calls[1].resolve(
      answer({
        verdict: "not_a_problem",
        owner: "none",
        cause: "It is a final check, run at the end by design",
        improvement: "",
        size: "none",
      }),
    );
    await f.look(runner);
    expect(readEntries(f.dir).map((entry) => entry.about)).toEqual(["project"]);
    expect(readEntries(f.improvements)).toEqual([]);
    expect(readSignal(f.dir, real.id)?.result?.verdict).toBe("confirmed");
    expect(readSignal(f.dir, alarm.id)?.result).toMatchObject({
      verdict: "not-a-problem",
      summary: "It is a final check, run at the end by design",
    });
    expect(f.pills.at(-1)).toMatchObject({
      level: "quiet",
      closed: "Checked a possible problem, and nothing is wrong",
      text: "Checked a possible problem, and nothing is wrong\nNoticed by the conversation: a check never ran\nIt is a final check, run at the end by design",
    });
  });

  it("merges into the entry the validator names as the same cause", async () => {
    vi.useFakeTimers();
    const f = setup();
    const runner = f.start();
    f.signal("one");
    await f.look(runner);
    f.calls[0].resolve(answer());
    await f.look(runner);
    const [entry] = readEntries(f.improvements);
    const second = f.signal("two");
    await f.look(runner);
    expect(f.calls[1].open).toEqual([
      { id: entry.id, about: "orca", cause: entry.cause },
    ]);
    f.calls[1].resolve(answer({ same_as: entry.id, cause: "worded anew" }));
    await f.look(runner);
    expect(readEntries(f.improvements)).toHaveLength(1);
    expect(readEntries(f.improvements)[0].seen).toHaveLength(2);
    expect(readSignal(f.dir, second.id)?.result).toMatchObject({
      entry: entry.id,
      merged: true,
      summary: entry.cause,
    });
    expect(f.pills.at(-1)?.closed).toBe(
      `Seen again, 2 times now: A sleep counts as a failed retry · /orca doctor ${entry.id}`,
    );
    // An entry that is not there is no reason to lose the finding.
    f.signal("three");
    await f.look(runner);
    f.calls[2].resolve(answer({ same_as: "H-none", owner: "environment" }));
    await f.look(runner);
    expect(readEntries(f.dir)).toHaveLength(1);
  });

  it("stays silent while another Pi holds the lock, and takes over once it is free", async () => {
    vi.useFakeTimers();
    const f = setup();
    fs.mkdirSync(f.dir, { recursive: true });
    const other = acquireOwnership(validatorLock(f.dir));
    const runner = f.start();
    f.signal();
    await f.look(runner);
    expect(runner.holds).toBe(false);
    expect(f.calls).toEqual([]);
    expect(f.pills).toEqual([]);
    other.release();
    // Not asked again at every look.
    await f.look(runner);
    expect(runner.holds).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await f.look(runner);
    expect(runner.holds).toBe(true);
    expect(f.calls).toHaveLength(1);
  });

  it("leaves the signal waiting when it is stopped mid-run, and the next validator runs it again", async () => {
    vi.useFakeTimers();
    const f = setup();
    const first = f.start();
    const signal = f.signal();
    await f.look(first);
    expect(f.calls[0].abort.aborted).toBe(false);
    await first.stop();
    expect(f.calls[0].abort.aborted).toBe(true);
    expect(first.holds).toBe(false);
    expect(readSignal(f.dir, signal.id)?.result).toBeUndefined();
    expect(readSignal(f.dir, signal.id)?.failed).toBeUndefined();
    // Stopped, it looks at nothing more.
    await f.look(first);
    expect(f.calls).toHaveLength(1);
    const second = f.start();
    await f.look(second);
    expect(f.calls).toHaveLength(2);
    f.calls[1].resolve(answer());
    await f.look(second);
    expect(readSignal(f.dir, signal.id)?.result?.verdict).toBe("confirmed");
    // The first pill was said before the reload, and is not said again.
    expect(
      f.headlines().filter((text) => text.startsWith("Checking")),
    ).toHaveLength(1);
  });

  it("stops a validator at its time limit and answers that it could not tell", async () => {
    vi.useFakeTimers();
    const f = setup();
    const runner = f.start();
    const signal = f.signal();
    await f.look(runner);
    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1);
    expect(f.calls[0].abort.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.calls[0].abort.aborted).toBe(true);
    expect(readSignal(f.dir, signal.id)?.result).toEqual({
      at: expect.any(String),
      verdict: "cannot-tell",
      summary: "The validator had no answer after 5 minutes and was stopped",
    });
    await f.look(runner);
    expect(f.calls).toHaveLength(1);
    expect(f.headlines().at(-1)).toBe(
      "Could not tell whether something is wrong",
    );
  });

  it("queues a too early signal once more for when its build is over, and then lets the answer stand", async () => {
    vi.useFakeTimers();
    const f = setup();
    const runner = f.start();
    f.setBuilding(true);
    const signal = f.signal("the phase takes long", { objective: "o1" });
    await f.look(runner);
    f.calls[0].resolve(
      answer({
        verdict: "too_early",
        owner: "none",
        cause: "The phase still runs",
      }),
    );
    await f.look(runner);
    expect(readSignal(f.dir, signal.id)).toMatchObject({
      early: { summary: "The phase still runs" },
    });
    expect(readSignal(f.dir, signal.id)?.result).toBeUndefined();
    await f.look(runner);
    expect(f.calls).toHaveLength(1);
    expect(f.headlines().at(-1)).toBe(
      "Too early to tell whether something is wrong: checked again once the build has stopped",
    );
    f.setBuilding(false);
    // The build is looked at only every ten seconds: the look may cost a process.
    await vi.advanceTimersByTimeAsync(10_000);
    await f.look(runner);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1].signal.early?.summary).toBe("The phase still runs");
    f.calls[1].resolve(
      answer({ verdict: "too_early", owner: "none", cause: "Nothing new" }),
    );
    await f.look(runner);
    expect(readSignal(f.dir, signal.id)?.result).toMatchObject({
      verdict: "too-early",
      summary: "Nothing new",
    });
    await f.look(runner);
    expect(f.calls).toHaveLength(2);
    expect(f.headlines().at(-1)).toBe(
      "Still too early to tell whether something is wrong",
    );
    // With no objective there is no build to wait for.
    const loose = f.signal("something odd");
    await f.look(runner);
    f.calls[2].resolve(answer({ verdict: "too_early", owner: "none" }));
    await f.look(runner);
    expect(readSignal(f.dir, loose.id)?.result?.verdict).toBe("too-early");
  });

  it("tries a validation that failed by itself once more, later, and then gives up", async () => {
    vi.useFakeTimers();
    const f = setup();
    let runner = f.start();
    const signal = f.signal();
    await f.look(runner);
    f.calls[0].reject(new Error("health agent failed: no model"));
    await f.look(runner);
    expect(readSignal(f.dir, signal.id)).toMatchObject({ failed: 1 });
    await f.look(runner);
    expect(f.calls).toHaveLength(1);
    // Another validator that takes over waits the minute out as well.
    await runner.stop();
    runner = f.start();
    await f.look(runner);
    expect(f.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await f.look(runner);
    expect(f.calls).toHaveLength(2);
    // An answer of another shape is a failure too.
    f.calls[1].resolve({ verdict: "yes" });
    await f.look(runner);
    expect(readSignal(f.dir, signal.id)?.result).toMatchObject({
      verdict: "cannot-tell",
      summary:
        "The validator failed 2 times: its answer did not have the shape asked for",
    });
  });

  it("lets an entry stand that was written before its validation could say so", async () => {
    vi.useFakeTimers();
    const f = setup();
    const signal = f.signal();
    // As a validator leaves it that died between its two writes.
    const entry = writeEntry(
      f.improvements,
      signal,
      {
        about: "orca",
        title: "A sleep counts as a failed retry",
        cause: "The retry counts a sleep",
        improvement: "Do not count it",
        evidence: [],
        orca: "0.1.1",
        repository: "/repo",
      },
      "no",
    );
    const runner = f.start();
    await f.look(runner);
    expect(f.calls).toEqual([]);
    expect(readSignal(f.dir, signal.id)?.result).toMatchObject({
      verdict: "confirmed",
      entry: entry.id,
    });
    expect(readEntries(f.improvements)).toHaveLength(1);
  });

  it("asks no third time when what it found cannot be written", async () => {
    vi.useFakeTimers();
    const f = setup();
    // A file where the entries about Orca would go.
    fs.writeFileSync(f.improvements, "");
    const runner = f.start();
    const signal = f.signal();
    for (const call of [0, 1]) {
      await f.look(runner);
      expect(f.calls).toHaveLength(call + 1);
      f.calls[call].resolve(answer());
      await f.look(runner);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    await vi.advanceTimersByTimeAsync(600_000);
    await f.look(runner);
    expect(f.calls).toHaveLength(2);
    expect(readSignal(f.dir, signal.id)?.result).toMatchObject({
      verdict: "cannot-tell",
    });
    expect(readSignal(f.dir, signal.id)?.result?.summary).toMatch(
      /^The validator failed 2 times: its result could not be recorded: /,
    );
  });

  it("says a pill again later when no chat took it, and never marks it told before", async () => {
    vi.useFakeTimers();
    let chat = false;
    const said: string[] = [];
    const f = setup({
      say: (pill) => {
        if (chat) said.push(pill.id);
        return chat;
      },
    });
    const runner = f.start();
    const signal = f.signal();
    await f.look(runner);
    f.calls[0].resolve(answer({ verdict: "cannot_tell", owner: "none" }));
    await f.look(runner);
    expect(readSignal(f.dir, signal.id)?.told).toBeUndefined();
    chat = true;
    await f.look(runner);
    expect(said).toEqual([`${signal.id}:taken`, `${signal.id}:result`]);
    await f.look(runner);
    expect(said).toHaveLength(2);
    expect(readSignals(f.dir)[0].told).toMatchObject({
      taken: expect.any(String),
      result: expect.any(String),
    });
  });

  it("words its pills from the signal alone", () => {
    const signal = fileSignal(
      path.join(
        fs.mkdtempSync(path.join(os.tmpdir(), "orca-health-pill-")),
        "h",
      ),
      {
        from: { kind: "agent", stage: "code-review" },
        objective: "20260102-100000-two-files",
        phase: "P2",
        what: `a review of the same\n tree ${"again ".repeat(60)}`,
      },
    );
    const pill = takenPill(signal);
    expect(pill.id).toBe(`${signal.id}:taken`);
    const [headline, detail] = pill.text.split("\n");
    // A model's text is never the headline: it is under it, cut between words.
    expect(headline).toBe("Checking a possible problem in the background");
    expect(pill.closed).toBe(headline);
    expect(detail).toMatch(
      /^Noticed by the code-review agent in 20260102-100000-two-files P2: a review of the same tree again .* again$/,
    );
    expect(detail.length).toBeLessThanOrEqual(480);
    // A title is ten words at most, whatever the validator gave.
    expect(
      titleOf("one two three four five six seven eight nine ten eleven."),
    ).toBe("one two three four five six seven eight nine ten…");
    expect(lostPill("odd output", "disk full")).toMatchObject({
      level: "warning",
      closed:
        "Could not save a report of a possible problem, so nobody looks into it",
    });
    expect(() => resultPill(signal)).toThrow(/no result/);
  });
});
