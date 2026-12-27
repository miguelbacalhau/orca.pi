import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
  type StatusColor,
  type StatusShorter,
  setStatusColor,
  setStatusShorter,
} from "../../../src/core/footer/api.ts";
import {
  age,
  followNotifications,
  footerStatus,
  type Listed,
  listed,
  type Notification,
  type NotificationSource,
  notificationStatus,
  notifications,
  refreshNotifications,
  registerSource,
  selectIn,
  takeSelection,
  URGENCY,
} from "../../../src/core/notifications/api.ts";
import wireNotifications from "../../../src/core/notifications/index.ts";

// The footer is asked as ever; what is registered with it can be read here.
vi.mock("../../../src/core/footer/api.ts", async (original) => {
  const actual =
    await original<typeof import("../../../src/core/footer/api.ts")>();
  return {
    ...actual,
    setStatusColor: vi.fn(actual.setStatusColor),
    setStatusShorter: vi.fn(actual.setStatusShorter),
  };
});

const item = (id: string, over: Partial<Notification> = {}): Notification => ({
  id,
  title: `Title of ${id}`,
  reason: `reason of ${id}`,
  urgency: "info",
  open: () => undefined,
  ...over,
});

/** A source the test changes by hand. */
function source(name: string, items: Notification[] = []) {
  const listeners = new Set<() => void>();
  const mine: NotificationSource & {
    items: Notification[];
    set(items: Notification[]): void;
    listeners: Set<() => void>;
  } = {
    name,
    color: "accent",
    items,
    listeners,
    list: () => mine.items,
    follow: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      mine.items = next;
      for (const listener of listeners) listener();
    },
  };
  return mine;
}
const list = (...items: (Partial<Listed> & { id: string })[]): Listed[] =>
  listed([
    source(
      "objective",
      items.map(({ id, ...over }) => item(id, over)),
    ),
  ]);

describe("the list of notifications", () => {
  it("is flat, the newest first whatever its source, and what has no time last", () => {
    const all = listed([
      source("objective", [item("a", { since: 10 }), item("b", { since: 30 })]),
      source("health", [item("checks"), item("H-1", { since: 20 })]),
      source("agent", [item("a", { since: 40 })]),
    ]);
    expect(all.map(({ key }) => key)).toEqual([
      "agent:a",
      "objective:b",
      "health:H-1",
      "objective:a",
      "health:checks",
    ]);
    expect(all[0]).toMatchObject({ source: "agent", color: "accent" });
  });

  it("has what the user has seen after what they have not, each the newest first", () => {
    const all = listed([
      source("objective", [
        item("read", { since: 50, seen: true }),
        item("older", { since: 10 }),
        item("known", { since: 60, seen: true }),
      ]),
      source("agent", [item("new", { since: 40 }), item("timeless")]),
    ]);
    expect(all.map(({ key }) => key)).toEqual([
      "agent:new",
      "objective:older",
      "agent:timeless",
      "objective:known",
      "objective:read",
    ]);
  });

  it("leaves a source out that fails, and keeps the others", () => {
    const broken = source("health");
    broken.list = () => {
      throw new Error("unreadable");
    };
    expect(
      listed([broken, source("agent", [item("a")])]).map(({ key }) => key),
    ).toEqual(["agent:a"]);
  });

  it("has a symbol for each urgency, so that none rests on its color", () => {
    const symbols = Object.values(URGENCY).map(({ symbol }) => symbol);
    expect(symbols.every(Boolean)).toBe(true);
    // What needs the user and what merely warns differ by more than a hue.
    expect(new Set(symbols).size).toBe(symbols.length);
  });

  it("tells an age in a few characters", () => {
    const now = 10 * 86_400_000;
    expect(
      [20_000, 4 * 60_000, 59 * 60_000, 3_600_000, 26 * 3_600_000, -5].map(
        (ago) => age(now - ago, now),
      ),
    ).toEqual(["now", "4m", "59m", "1h", "1d", "now"]);
  });
});

describe("what the footer says of them", () => {
  it("says nothing of none, and of one what it is without a count", () => {
    expect(footerStatus([])).toBeUndefined();
    expect(
      footerStatus(
        list({
          id: "a",
          name: "gear-sockets",
          reason: "Build plan 1?",
          urgency: "needs",
        }),
      ),
    ).toEqual({
      text: "! gear-sockets: Build plan 1?",
      shorter: ["! gear-sockets"],
      color: "warning",
    });
    // Without a short name it is called by its title.
    expect(footerStatus(list({ id: "a", reason: "" }))).toEqual({
      text: "Title of a",
      shorter: [],
      color: "dim",
    });
  });

  it("counts the whole list and names the newest of the highest class: what needs the user, then what failed, then the rest", () => {
    const rest = [
      { id: "h", name: "checks", reason: "drifted", since: 90 },
      {
        id: "done",
        name: "cards",
        reason: "its build ended",
        since: 80,
        urgency: "finished",
      },
      {
        id: "warn",
        name: "seals",
        reason: "its build ended",
        since: 70,
        urgency: "warning",
      },
    ] as const;
    expect(footerStatus(list(...rest))).toEqual({
      text: "3 · checks: drifted",
      shorter: ["3 · checks", "3"],
      color: "dim",
    });
    const failed = [
      ...rest,
      {
        id: "f1",
        name: "web-research",
        reason: "failed after 2m",
        since: 10,
        urgency: "failed",
      },
      {
        id: "f2",
        name: "drafter",
        reason: "failed after 9s",
        since: 20,
        urgency: "failed",
      },
    ] as const;
    expect(footerStatus(list(...failed))).toEqual({
      text: "! 5 · drafter: failed after 9s",
      shorter: ["! 5 · drafter", "! 5"],
      color: "error",
    });
    const needs = [
      ...failed,
      {
        id: "q1",
        name: "gear",
        reason: "Build plan 1?",
        since: 5,
        urgency: "needs",
      },
      {
        id: "q2",
        name: "older",
        reason: "Which one?",
        since: 1,
        urgency: "needs",
      },
    ] as const;
    expect(footerStatus(list(...needs))).toEqual({
      text: "! 7 · gear: Build plan 1?",
      shorter: ["! 7 · gear", "! 7"],
      color: "warning",
    });
  });

  it("counts what the user has seen, names it only under everything they have not, and never calls with it", () => {
    const seen = [
      {
        id: "turn",
        name: "gear",
        reason: "your turn",
        since: 90,
        urgency: "needs",
        seen: true,
      },
      {
        id: "known",
        name: "drafter",
        reason: "failed after 9s",
        since: 95,
        urgency: "failed",
        seen: true,
      },
    ] as const;
    // Only seen ones: the highest class of them, dim and without the mark.
    expect(footerStatus(list(...seen))).toEqual({
      text: "2 · gear: your turn",
      shorter: ["2 · gear", "2"],
      color: "dim",
    });
    // Anything unseen comes before them, whatever its class and its age.
    expect(
      footerStatus(
        list(...seen, { id: "h", name: "checks", reason: "drifted", since: 1 }),
      ),
    ).toEqual({
      text: "3 · checks: drifted",
      shorter: ["3 · checks", "3"],
      color: "dim",
    });
    expect(
      footerStatus(
        list(...seen, {
          id: "f",
          name: "research",
          reason: "failed after 2m",
          since: 2,
          urgency: "failed",
        }),
      ),
    ).toEqual({
      text: "! 3 · research: failed after 2m",
      shorter: ["! 3 · research", "! 3"],
      color: "error",
    });
  });

  it("says a reason as one bounded line of plain text", () => {
    const status = footerStatus(
      list({
        id: "a",
        name: "na\x1b[2Jme",
        reason: `first\nsecond\x07 ${"long ".repeat(100)}`,
        urgency: "needs",
      }),
    );
    expect(status?.text).toMatch(/^! name: first second long /);
    expect(status?.text.length).toBeLessThan(230);
    // Cut between two words.
    expect(status?.text).toMatch(/ long…$/);
  });
});

describe("the sources and the status", () => {
  it("lists what its sources say now, tells who follows of each change, and sets the one status", () => {
    const handlers = new Map<string, (event: unknown, ctx: never) => void>();
    wireNotifications({
      on: (name: string, handler: never) => handlers.set(name, handler),
    } as unknown as ExtensionAPI);
    const setStatus = vi.fn();
    const ctx = { ui: { setStatus } } as unknown as ExtensionContext;
    handlers.get("session_start")?.({}, ctx as never);
    expect(setStatus).toHaveBeenLastCalledWith("notifications", undefined);
    const heard = vi.fn();
    const unfollow = followNotifications(heard);
    const objectives = source("objective", [
      item("a", { name: "gear", reason: "Build plan 1?", urgency: "needs" }),
    ]);
    const remove = registerSource(objectives);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(setStatus).toHaveBeenLastCalledWith(
      "notifications",
      "! gear: Build plan 1?",
    );
    const agents = source("agent");
    registerSource(agents);
    agents.set([
      item("x", {
        name: "drafter",
        reason: "failed after 9s",
        urgency: "failed",
        since: 5,
      }),
    ]);
    const text = "! 2 · gear: Build plan 1?";
    expect(setStatus).toHaveBeenLastCalledWith("notifications", text);
    expect(notificationStatus()).toBe(text);
    expect(notifications().map(({ key }) => key)).toEqual([
      "agent:x",
      "objective:a",
    ]);
    // A source that says it changed where the status stays the same has the
    // list asked anew, and the footer is set nothing.
    const sets = setStatus.mock.calls.length;
    const asked = vi.spyOn(objectives, "list");
    agents.set([...agents.items]);
    expect(notifications()).toHaveLength(2);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(setStatus).toHaveBeenCalledTimes(sets);
    // Without a word of a source the list is what it was, until somebody
    // who looks at it has it asked anew.
    objectives.items = [
      item("a", { name: "gear", reason: "Build plan 2?", urgency: "needs" }),
    ];
    expect(notifications()[1]?.reason).toBe("Build plan 1?");
    expect(asked).toHaveBeenCalledTimes(1);
    refreshNotifications();
    expect(notifications()[1]?.reason).toBe("Build plan 2?");
    expect(setStatus).toHaveBeenLastCalledWith(
      "notifications",
      "! 2 · gear: Build plan 2?",
    );
    objectives.set([
      item("a", { name: "gear", reason: "Build plan 1?", urgency: "needs" }),
    ]);
    asked.mockRestore();
    // The footer is told how the very text it was given looks and shortens.
    const [key, color] = vi.mocked(setStatusColor).mock.calls.at(-1) as [
      string,
      StatusColor,
    ];
    const [, shorter] = vi.mocked(setStatusShorter).mock.calls.at(-1) as [
      string,
      StatusShorter,
    ];
    expect(key).toBe("notifications");
    expect(color(text)).toBe("warning");
    expect(shorter(text)).toEqual(["! 2 · gear", "! 2"]);
    expect(color("another")).toBeUndefined();
    expect(shorter("another")).toEqual([]);
    // A source of the same name takes the place of the one before.
    const again = source("objective");
    registerSource(again);
    expect(objectives.listeners.size).toBe(0);
    expect(setStatus).toHaveBeenLastCalledWith(
      "notifications",
      "! drafter: failed after 9s",
    );
    // One that was replaced takes nothing out as it goes.
    remove();
    again.set([item("b")]);
    expect(notifications()).toHaveLength(2);
    // What resolved is gone, and with the last of them the status.
    agents.set([]);
    again.set([]);
    expect(setStatus).toHaveBeenLastCalledWith("notifications", undefined);
    expect(notificationStatus()).toBeUndefined();
    // A session that ended is told of nothing more.
    handlers.get("session_shutdown")?.({}, ctx as never);
    const calls = setStatus.mock.calls.length;
    agents.set([item("y")]);
    expect(setStatus).toHaveBeenCalledTimes(calls);
    unfollow();
    agents.set([]);
  });

  it("hands a mode what to select as it is entered, once", () => {
    selectIn("health", "H-1");
    selectIn("health", "H-2");
    expect(takeSelection("agents")).toBeUndefined();
    expect(takeSelection("health")).toBe("H-2");
    expect(takeSelection("health")).toBeUndefined();
  });
});
