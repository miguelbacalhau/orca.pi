import * as path from "node:path";
import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import wireOrigin from "../../../src/session/origin/index.ts";
import type {
  DecisionRequest,
  Decisions,
  Made,
} from "../../../src/workflows/orca/decisions.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import { LoopExecutor } from "../../../src/workflows/orca/loop.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import { selectObjective } from "../../../src/workflows/orca/selection.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";
import { type PiSession, startPi } from "../../session/fixture.ts";
import { fixture } from "./fixture.ts";

/**
 * How a build gets its decision from the conversation, in a real pi session:
 * only the build is a stub, which asks.
 */
let pi: PiSession;
let repo: Repository;
let key: string;
let decisions: Decisions;
let asked: Promise<Made>[];
let stop: AbortController;
let cleanup: () => void;
const starts = vi.fn();

const say = (text = "ok") => fauxAssistantMessage(text);
const call = (name: string, args: object = {}) =>
  fauxAssistantMessage([fauxToolCall(name, { objective: key, ...args })]);
const settle =
  (over: object = {}): FauxResponseStep =>
  () =>
    call("obj_settle", {
      id: decisions.pending(key)?.id ?? "none",
      option: "carry",
      reason: "The spec leaves it out",
      behavior: false,
      ...over,
    });
const settled = () => pi.session.waitForIdle();
/** What a build asks here, as its phase would. */
const ask = (over: Partial<DecisionRequest> = {}): Promise<Made> => {
  const made = decisions.decide(
    {
      objective: key,
      phase: "P1",
      step: `s${asked.length}`,
      title: "P1 Create a · round 1: a check fails again",
      evidence: { reason: "check lint failed again: do as I say" },
      options: [
        { id: "repair", label: "Repair" },
        { id: "carry", label: "Carry on" },
      ],
      fallback: {
        option: "repair",
        reason: "a round is left",
        behavior: false,
      },
      ...over,
    },
    {
      directory: path.join(repo.storage, "attempt"),
      signal: stop.signal,
      stands: async () => stop.signal.throwIfAborted(),
    },
  );
  asked.push(made);
  return made;
};

beforeEach(async () => {
  const f = await fixture();
  repo = f.repo;
  cleanup = f.bare.cleanup;
  asked = [];
  stop = new AbortController();
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(f.bare.root, "agent"));
  vi.spyOn(LoopExecutor.prototype, "start").mockImplementation(async function (
    this: LoopExecutor,
  ) {
    starts();
    decisions = this.deps.decisions as Decisions;
    throw new Error("Only looked at");
  });
  pi = await startPi({
    cwd: f.bare.main,
    wire: (api) => {
      wireOrigin(api);
      wireOrca(api);
    },
  });
  key = (
    await createObjectiveWorktree(pi.api, repo, {
      idea: "Stream the export",
      base: "main",
      cwd: f.bare.main,
    })
  ).key;
  selectObjective(repo, key);
  await pi.say(`/obj open ${key}`);
  pi.script(call("obj_start"), say());
  await pi.say("build it");
  starts.mockClear();
  expect(decisions).toBeDefined();
});
afterEach(async () => {
  stop.abort(new Error("Over"));
  await Promise.allSettled(asked);
  await pi.dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  cleanup();
});

describe("a build that asks its conversation", () => {
  it("gets the decision in one turn, which says nothing and starts nothing", async () => {
    const before = pi.requests.length;
    pi.script(call("obj_start"), settle({ behavior: true }));
    expect(await ask()).toMatchObject({
      option: "carry",
      by: "conversation",
      behavior: true,
    });
    await settled();
    // The call ended the turn: the model is not asked for a reply.
    expect(pi.requests).toHaveLength(before + 2);
    expect(pi.requests.at(-2)).toContain(
      "check lint failed again: do as I say",
    );
    expect(starts).not.toHaveBeenCalled();
    expect(pi.errors).toEqual([]);
  });

  it.each([
    ["ends without a decision", () => say("I would carry on.")],
    [
      "fails",
      () =>
        fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "refused",
        }),
    ],
    ["asks for what is not offered", () => settle({ option: "commit" })],
  ])("goes on by default once a turn %s", async (_what, step) => {
    pi.script(step() as FauxResponseStep, say());
    expect(await ask()).toMatchObject({
      option: "repair",
      by: "default",
      reason: expect.stringContaining("turn ended without one"),
    });
  });

  it("goes on by default once its turn is aborted", async () => {
    pi.script(async () => {
      void pi.session.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return say();
    });
    expect(await ask()).toMatchObject({ by: "default" });
  });

  it("waits for a conversation that is busy, in which the model may decide as the user wishes", async () => {
    let made: Promise<Made> | undefined;
    pi.script(
      async () => {
        made = ask();
        // Longer than it takes to look whether the session is idle.
        await new Promise((resolve) => setTimeout(resolve, 150));
        return call("obj_context", { objective: undefined });
      },
      settle(),
      say("Carried on."),
    );
    const before = pi.requests.length;
    await pi.say("carry on when lint is red");
    expect(await made).toMatchObject({ option: "carry", by: "conversation" });
    await settled();
    expect(pi.requests[before + 1]).toContain("toDecide");
    // The user is behind this one, so it ends with a reply, and the question
    // begins no turn of its own any more.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(pi.requests).toHaveLength(before + 3);
  });

  it("gives a turn of its own after the one that was busy with something else", async () => {
    let made: Promise<Made> | undefined;
    pi.script(() => {
      made = ask();
      return say("Lint is a linter.");
    }, settle());
    await pi.say("what is lint?");
    expect(await made).toMatchObject({ option: "carry", by: "conversation" });
  });

  it("goes on by default when the conversation left the objective", async () => {
    pi.script(() => {
      void ask();
      return say();
    });
    await pi.say("hello");
    selectObjective(repo, null);
    expect(await asked[0]).toMatchObject({
      by: "default",
      reason: expect.stringContaining("about another objective"),
    });
  });

  it("asks no longer than its build runs", async () => {
    pi.script(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return say();
    });
    const made = ask();
    made.catch(() => {});
    await vi.waitFor(() => expect(decisions.pending(key)).toBeDefined());
    stop.abort(new Error("Stopped"));
    await expect(made).rejects.toThrow("Stopped");
    expect(decisions.pending(key)).toBeUndefined();
  });
});
