import { describe, expect, it } from "vitest";
import {
  executorIndicator,
  indicatorColor,
  phaseActivity,
  phaseName,
  type StandingFacts,
  standingOf,
  standingText,
} from "../../../src/workflows/orca/status.ts";

const stage = (key: string, name: string) => ({
  type: "stage",
  data: { key, stage: name, cwd: "/w" },
});

describe("indicator color", () => {
  it("reads the footer indicator's color off its leading symbol", () => {
    expect(indicatorColor("⠙ orca spec")).toBe("accent");
    expect(indicatorColor("! orca needs you")).toBe("warning");
    expect(indicatorColor("■ orca cancelling")).toBe("warning");
    expect(indicatorColor("✓ done")).toBe("success");
    expect(indicatorColor("✕ failed")).toBe("error");
    expect(indicatorColor("orca")).toBeUndefined();
    expect(indicatorColor("")).toBeUndefined();
  });
});

describe("phase names", () => {
  it("shows the short name of a stored phase, and lowercases any other", () => {
    expect(
      [
        "Preflight",
        "Specification",
        "Planning",
        "Implementation",
        "Verification",
        "Setup",
      ].map(phaseName),
    ).toEqual(["preflight", "spec", "plan", "implement", "verify", "setup"]);
  });
});

describe("executor indicator", () => {
  it("says a loop's phase, its count and stage, a ruling awaited, and a stop", () => {
    expect(
      executorIndicator({ phase: "P3", total: 6, stage: "code-review" }, 0),
    ).toBe("⠋ orca P3/6 code-review");
    expect(executorIndicator({ phase: "P1", total: 2 }, 1)).toBe("⠙ orca P1/2");
    expect(executorIndicator({ total: 2 }, 0)).toBe("⠋ orca final acceptance");
    expect(
      executorIndicator(
        { phase: "P3", total: 6, waiting: true, stopping: true },
        0,
      ),
    ).toBe("! orca needs you");
    expect(
      executorIndicator({ phase: "P3", total: 6, stopping: true }, 0),
    ).toBe("■ orca stopping");
  });
});

describe("phase activity", () => {
  it("takes the phase's last stage and its highest review round, counted from 1", () => {
    const history = [
      stage("P1/plan", "plan"),
      stage("P1/implement", "implement"),
      stage("P2/implement", "implement"),
      stage("P1/review/round-0", "code-review"),
      stage("P1/repair/round-1", "repair"),
      stage("P1/review/round-1", "code-review"),
      { type: "review", data: { key: "P1" } },
      stage("P10/implement", "implement"),
    ];
    expect(phaseActivity(history, "P1")).toEqual({
      stage: "code-review",
      round: 2,
    });
    expect(phaseActivity(history, "P2")).toEqual({ stage: "implement" });
    expect(phaseActivity(history, "P3")).toEqual({});
    // A run's conflict repair belongs to its phase.
    expect(
      phaseActivity([stage("P2-conflict-1/repair", "repair")], "P2"),
    ).toEqual({ stage: "repair" });
  });
});

describe("what an objective does", () => {
  const up = {
    state: { name: "ready" },
    over: false,
    up: true,
    busy: false,
  } as const;
  const build = { phase: "P3", total: 6, stage: "code-review", round: 2 };
  const unread = { says: "Which one?", read: false };
  const ended = (name: "failed" | "exited", stopped = false) => ({
    state: { name, reason: "Killed" },
    over: true,
    up: false,
    busy: false,
    stopped,
  });
  it.each<[StandingFacts, number, string]>([
    // An open question needs the user, a build beside it or not.
    [{ session: up, build, question: "Which?" }, 0, "needs you: Which?"],
    [{ session: up, build }, 1, "building P3/6 code-review r2"],
    [
      { session: { ...up, busy: true }, build },
      1,
      "building P3/6 code-review r2",
    ],
    [{ session: up, build: { total: 6 } }, 1, "building final acceptance"],
    [
      { session: up, build: { ...build, waitsFor: "Two files" } },
      1,
      "building P3/6, waits for the checks of Two files",
    ],
    [
      { session: up, build: { ...build, decides: true } },
      1,
      "building P3/6 code-review r2, decides how to go on",
    ],
    [
      {
        session: up,
        build: {
          ...build,
          outage: {
            since: new Date(2026, 10, 5, 23, 4).toISOString(),
            until: new Date(new Date().setHours(9, 30)).toISOString(),
          },
        },
      },
      1,
      "building P3/6 code-review r2, waits for the connection to the provider since Nov 5 23:04, tries again at 09:30",
    ],
    [{ session: { ...up, busy: true }, planning: true }, 1, "planning"],
    [{ session: { ...up, busy: true } }, 1, "working"],
    [
      { session: { ...up, busy: true, command: "/obj start" } },
      1,
      "working: /obj start",
    ],
    [{ session: up }, 2, "waits for a prompt"],
    // So does a reply they have not read, once nothing runs.
    [{ session: up, reply: unread }, 0, "needs you: Which one?"],
    [{ session: up, reply: { says: "", read: false } }, 0, "needs you"],
    [
      { session: up, reply: { ...unread, read: true } },
      2,
      "your turn: Which one?",
    ],
    [{ session: { ...up, busy: true }, reply: unread }, 1, "working"],
    [{ session: up, planning: true, reply: unread }, 1, "planning"],
    [
      { session: up, build: { total: 6 }, reply: unread },
      1,
      "building final acceptance",
    ],
    [
      { session: up, reply: unread, question: "First?" },
      0,
      "needs you: First?",
    ],
    [{ session: ended("exited"), reply: unread }, 3, "ended: Killed"],
    [
      { session: { ...up, up: false, state: { name: "launching" } } },
      1,
      "starting",
    ],
    [{ session: { ...up, up: false, over: true }, build }, 1, "stopping"],
    [{ session: ended("exited") }, 3, "ended: Killed"],
    [{ session: ended("failed") }, 3, "did not start: Killed"],
    [{ session: ended("exited", true) }, 3, "not running"],
    [{ owner: "pid 7" }, 2, "in another Pi: pid 7"],
    [
      { owner: "pid 7", build },
      1,
      "building P3/6 code-review r2: in another Pi, pid 7",
    ],
    [{ session: ended("exited"), owner: "pid 7" }, 2, "in another Pi: pid 7"],
    [{ here: true }, 2, "this conversation"],
    [{}, 3, "not running"],
  ])("%j", (facts, rank, text) => {
    const standing = standingOf(facts);
    expect([standing.rank, standingText(standing)]).toEqual([rank, text]);
  });
});
