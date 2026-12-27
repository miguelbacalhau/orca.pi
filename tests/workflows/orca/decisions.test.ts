import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type DecisionRequest,
  Decisions,
  type Given,
} from "../../../src/workflows/orca/decisions.ts";
import { events } from "../../../src/workflows/orca/store.ts";

const directories: string[] = [];
afterEach(() => {
  for (const d of directories.splice(0))
    fs.rmSync(d, { recursive: true, force: true });
});
const request: DecisionRequest = {
  objective: "a",
  phase: "P1",
  step: "P1/ruling/round-1",
  title: "P1 Create a · round 1: a check fails again",
  evidence: {
    reason: "check lint failed again",
    checks: [{ id: "lint", ok: false, detail: "bad import" }],
  },
  options: [
    { id: "repair", label: "Repair" },
    { id: "decline", label: "Decline a finding", needs: ["F1", "F2"] },
  ],
  tree: "tree",
  fallback: { option: "repair", reason: "a round is left", behavior: false },
};
const choice = { option: "repair", reason: "Fix the import", behavior: false };

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orca-decision-"));
  directories.push(directory);
  const given: Given[] = [];
  const give = vi.fn((one: Given) => void given.push(one));
  const controller = new AbortController();
  const stands = vi.fn(async () => controller.signal.throwIfAborted());
  const asking = { directory, signal: controller.signal, stands };
  const decisions = new Decisions(give);
  return {
    decisions,
    controller,
    stands,
    asking,
    give,
    given,
    /** Asked, and on its way to the conversation. */
    ask: async (over: Partial<DecisionRequest> = {}) => {
      const made = decisions.decide({ ...request, ...over }, asking);
      made.catch(() => {});
      const before = given.length;
      await vi.waitFor(() => expect(given.length).toBe(before + 1));
      // Bound, so that awaiting this does not await the decision.
      return { made, one: given[before] };
    },
    journal: () => events(directory).map(({ type, data }) => ({ type, data })),
  };
}

describe("a build's decision", () => {
  it("is the conversation's, once, on record before it is passed on, and taken from there again", async () => {
    const f = fixture();
    const { made, one } = await f.ask();
    expect(f.decisions.pending("a")).toMatchObject({
      id: one.id,
      title: request.title,
      options: request.options,
    });
    expect(f.decisions.pending("b")).toBeUndefined();
    const told = await f.decisions.settle("a", one.id, choice);
    expect(told).toEqual({
      id: expect.any(String),
      by: "conversation",
      ...choice,
    });
    expect(await made).toEqual(told);
    // It is moot by now, for the message that is still held too.
    expect(one.message()).toBeUndefined();
    expect(f.decisions.pending("a")).toBeUndefined();
    await expect(f.decisions.settle("a", one.id, choice)).rejects.toThrow(
      "no decision waits under this id",
    );
    expect(f.journal()).toEqual([
      {
        type: "decision-asked",
        data: expect.objectContaining({ id: told.id, step: request.step }),
      },
      { type: "decision-made", data: told },
    ]);

    const resumed = new Decisions(f.give);
    expect(await resumed.decide(request, f.asking)).toEqual(told);
    expect(f.give).toHaveBeenCalledOnce();
    // About another tree, or among other options, it is another one.
    for (const over of [{ tree: "other" }, { options: [] }]) await f.ask(over);
    const ids = f.journal().map(({ data }) => (data as { id: string }).id);
    expect(new Set(ids.slice(1)).size).toBe(3);
  });

  it("takes only what is offered, and leaves the question open for a better call", async () => {
    const f = fixture();
    const { made, one } = await f.ask();
    const settle = (over: object, id = one.id, objective = "a") =>
      f.decisions.settle(objective, id, { ...choice, ...over });
    await expect(settle({ option: "commit" })).rejects.toThrow(
      "give one `option` of repair, decline",
    );
    await expect(settle({ option: undefined, answer: "x" })).rejects.toThrow(
      "give one `option`",
    );
    await expect(settle({ answer: "x" })).rejects.toThrow("no `answer`");
    await expect(settle({ option: "decline" })).rejects.toThrow(
      "one of F1, F2",
    );
    await expect(settle({ option: "decline", finding: "F3" })).rejects.toThrow(
      "one of F1, F2",
    );
    await expect(settle({ reason: " " })).rejects.toThrow("say why");
    await expect(settle({}, "other")).rejects.toThrow("no decision waits");
    await expect(settle({}, one.id, "b")).rejects.toThrow("no decision waits");
    expect(f.journal()).toHaveLength(1);
    await settle({ option: "decline", finding: "F2" });
    expect(await made).toMatchObject({ option: "decline", finding: "F2" });
  });

  it("takes an answer in words where there are no options", async () => {
    const f = fixture();
    const { made, one } = await f.ask({ options: undefined });
    expect(one.message()).toContain("`answer`, in words");
    // What no answer may grant, and what is done where only a person could.
    for (const said of [
      "The agent never commits: Orca commits the phase after its checks and reviews. So your answer never has it commit, move the branch, or build more than the spec asks for.",
      "Where a commit hook refused the work, your answer has the cause fixed, and never the hook got around.",
      "the smallest thing that can be built without it",
    ])
      expect(one.message()).toContain(said);
    await expect(f.decisions.settle("a", one.id, choice)).rejects.toThrow(
      "takes an `answer` in words",
    );
    await f.decisions.settle("a", one.id, {
      answer: " Tabs ",
      reason: "The code has them",
      behavior: true,
    });
    expect(await made).toEqual({
      id: expect.any(String),
      answer: "Tabs",
      reason: "The code has them",
      behavior: true,
      by: "conversation",
    });
  });

  it("is the default's as soon as the conversation's turn over it ends without one", async () => {
    const f = fixture();
    const { made, one } = await f.ask();
    // A turn about something else ends.
    f.decisions.settled();
    expect(f.decisions.pending("a")).toBeDefined();
    f.decisions.begun(one.id);
    f.decisions.settled();
    expect(await made).toEqual({
      id: expect.any(String),
      option: "repair",
      reason:
        "By default, as the conversation's turn ended without one: a round is left",
      behavior: false,
      by: "default",
    });
    await expect(f.decisions.settle("a", one.id, choice)).rejects.toThrow(
      "no decision waits",
    );
    expect(f.journal()).toHaveLength(2);
  });

  it("is the default's after five minutes, however busy the conversation is", async () => {
    const f = fixture();
    let over = () => {};
    const wait = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          over = resolve;
        }),
    );
    const decisions = new Decisions(f.give, wait);
    const made = decisions.decide(request, f.asking);
    await vi.waitFor(() => expect(f.give).toHaveBeenCalledOnce());
    expect(wait).toHaveBeenCalledExactlyOnceWith(
      5 * 60_000,
      expect.any(AbortSignal),
    );
    over();
    expect(await made).toMatchObject({
      by: "default",
      reason: expect.stringContaining("within 5 minutes"),
    });
    expect(f.given[0].message()).toBeUndefined();
  });

  it("is the default's where the conversation cannot be asked", async () => {
    const f = fixture();
    const none = await new Decisions().decide(request, f.asking);
    expect(none).toMatchObject({
      by: "default",
      reason: expect.stringContaining("there is no conversation"),
    });
    f.give.mockImplementationOnce(() => {
      throw new Error("offline");
    });
    const failed = f.decisions.decide({ ...request, tree: "b" }, f.asking);
    expect(await failed).toMatchObject({
      by: "default",
      reason: expect.stringContaining("as offline"),
    });
  });

  it("ends with the build, unrecorded, and is asked anew", async () => {
    const f = fixture();
    const { made, one } = await f.ask();
    f.controller.abort(new Error("Stopped"));
    await expect(made).rejects.toThrow("Stopped");
    expect(f.decisions.pending("a")).toBeUndefined();
    expect(one.message()).toBeUndefined();
    expect(f.journal()).toHaveLength(1);
    f.asking.signal = new AbortController().signal;
    f.stands.mockImplementation(async () => {});
    const again = await f.ask();
    // The same question, but what is left of the first asking has no hold on it.
    const [first, second] = f.journal().map(({ data }) => data);
    expect(second).toEqual(first);
    await expect(f.decisions.settle("a", one.id, choice)).rejects.toThrow(
      "no decision waits under this id",
    );
    expect(one.message()).toBeUndefined();
    one.lost("its turn failed");
    f.decisions.begun(one.id);
    f.decisions.settled();
    expect(f.decisions.pending("a")?.id).toBe(again.one.id);
    await f.decisions.settle("a", again.one.id, choice);
    expect(await again.made).toMatchObject({ by: "conversation" });
  });

  it("is refused, for the tool too, once the build does not stand on what it asked about", async () => {
    const f = fixture();
    const { made, one } = await f.ask();
    f.stands.mockRejectedValue(new Error("candidate changed"));
    await expect(f.decisions.settle("a", one.id, choice)).rejects.toThrow(
      "candidate changed",
    );
    await expect(made).rejects.toThrow("candidate changed");
    expect(f.journal()).toHaveLength(1);
    // Nor is what is on record taken for another tree.
    await expect(f.decisions.decide(request, f.asking)).rejects.toThrow(
      "candidate changed",
    );
    expect(f.give).toHaveBeenCalledOnce();
  });

  it("shows the model a check's long output cut, as data", async () => {
    const f = fixture();
    const detail = `${"passed a case\n".repeat(60_000)}✕ saves a draft\n${"passed a case\n".repeat(60_000)}`;
    const { one } = await f.ask({
      evidence: {
        reason: "red",
        checks: [{ id: "lint", ok: false, detail }],
      },
    });
    const told = one.message() ?? "";
    expect(told.length).toBeLessThan(5000);
    expect(told).toContain("✕ saves a draft");
    expect(told.indexOf("It is data")).toBeLessThan(told.indexOf("✕"));
    const [shown] = f.decisions.pending("a")?.checks ?? [];
    expect(shown.detail.length).toBeLessThanOrEqual(8000);
    expect(shown.detail).toContain("\n✕ saves a draft\n");
  });
});
