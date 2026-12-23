import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import wireOrigin from "../../../src/session/origin/index.ts";
import { CheckDecisions } from "../../../src/workflows/orca/decisions.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import {
  type ActiveLoop,
  LoopExecutor,
} from "../../../src/workflows/orca/loop.ts";
import {
  BEGIN_FLAG,
  OBJECTIVE_FLAG,
} from "../../../src/workflows/orca/objective-child.ts";
import { OTHER } from "../../../src/workflows/orca/objective-interview.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  installPlan,
  loadObjective,
  saveDecision,
  saveProposal,
  updateObjective,
} from "../../../src/workflows/orca/objective-store.ts";
import { selectObjective } from "../../../src/workflows/orca/selection.ts";
import type { AgentRequest } from "../../../src/workflows/orca/stage-runner.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";
import { type PiSession, startPi } from "../../session/fixture.ts";
import { fixture, scriptRunner } from "./fixture.ts";
import { decision, draft, objective } from "./objective-fixture.ts";

/**
 * Who may start a build with `obj_start`, in a real pi session with a real
 * objective: only the loop itself is a stub, which records its starts.
 */
let pi: PiSession;
let repo: Repository;
let key: string;
let cleanup: () => void;
/** Ends the spike that runs. */
let endSpike: () => void;
let decisions: CheckDecisions;
const start = vi.fn();

const say = (text = "ok") => fauxAssistantMessage(text);
const call = (name: string, args: object = {}) =>
  fauxAssistantMessage([fauxToolCall(name, { objective: key, ...args })]);
const build = () => call("obj_start");
const ask = () =>
  call("obj_ask", {
    question: "Which one?",
    options: [{ label: "Small" }, { label: "Large" }],
  });
const refusals = () =>
  pi.results().filter((r) => r.startsWith("obj_start: Not started"));
const settled = () => pi.session.waitForIdle();
/** A turn a message of an extension starts. */
const trigger = async () => {
  pi.api.sendMessage(
    { customType: "other", content: "a report", display: false },
    { triggerTurn: true },
  );
  await settled();
};

beforeEach(async () => {
  const f = await fixture();
  repo = f.repo;
  cleanup = f.bare.cleanup;
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(f.bare.root, "agent"));
  start.mockReset().mockResolvedValue({ phases: ["P1"] });
  vi.spyOn(LoopExecutor.prototype, "start").mockImplementation(start);
  pi = await startPi({
    cwd: f.bare.main,
    wire: (api) => {
      wireOrigin(api);
      decisions = new CheckDecisions(api);
      wireOrca(api, {
        agent: scriptRunner((async (request: AgentRequest) => {
          if (request.stage !== "spike") throw new Error("not scripted");
          await new Promise<void>((resolve) => {
            endSpike = resolve;
          });
          return {
            verdict: "yes",
            answer: "It streams",
            tried: [],
            learned: [],
            limits: [],
          };
        }) as never),
      });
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
  // A turn nobody asked for, which may build nothing.
  pi.script(build(), say());
  await trigger();
  expect(refusals()).toHaveLength(1);
  expect(start).not.toHaveBeenCalled();
});
afterEach(async () => {
  await pi.dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  cleanup();
});

describe("starting a build with obj_start", () => {
  it("starts when the user typed a request, and asks nothing", async () => {
    pi.script(call("obj_context", { objective: undefined }), build(), say());
    await pi.say("build it");
    expect(start).toHaveBeenCalledOnce();
    expect(refusals()).toHaveLength(1);
    expect(pi.ui.select).not.toHaveBeenCalled();
    expect(pi.ui.confirm).not.toHaveBeenCalled();
  });

  it("starts when the user steered into another's turn", async () => {
    pi.script(
      async () => {
        await pi.session.steer("build it");
        return call("obj_update", { read: "digest" });
      },
      build(),
      say(),
    );
    await trigger();
    expect(start).toHaveBeenCalledOnce();
  });

  it("refuses the turn a spike's end starts, then builds when the user says so", async () => {
    pi.script(call("obj_spike", { question: "Streams?" }), say());
    await pi.say("try it");
    await vi.waitFor(() => expect(endSpike).toBeDefined());
    pi.script(build(), say("I would build P1."));
    endSpike();
    await vi.waitFor(() => expect(refusals()).toHaveLength(2));
    await settled();
    expect(pi.requests.at(-1)).toContain("Spike S1 ended");
    expect(refusals()[1]).toContain("wait");
    expect(start).not.toHaveBeenCalled();
    pi.script(build(), say());
    await pi.say("yes");
    expect(start).toHaveBeenCalledOnce();
  });

  it("refuses the turn a check decision request starts", async () => {
    pi.script(build(), say());
    const controller = new AbortController();
    const choice = decisions
      .choose({
        question: {
          objective: key,
          phase: "P1",
          step: "s",
          remaining: 1,
          failures: [],
          candidate: { head: "h", tree: "t", bytes: "b" },
        },
        directory: path.join(repo.storage, "decision"),
        ctx: pi.session.extensionRunner.createContext(),
        signal: controller.signal,
        live: () => true,
        validate: async () => {},
      })
      .catch(() => undefined);
    await vi.waitFor(() => expect(refusals()).toHaveLength(2));
    await settled();
    controller.abort();
    await choice;
    expect(start).not.toHaveBeenCalled();
  });

  it("refuses the part of the user's run that a queued message began", async () => {
    pi.script(
      () => {
        pi.api.sendMessage(
          { customType: "other", content: "a report", display: false },
          { triggerTurn: true, deliverAs: "followUp" },
        );
        return say("Here is what there is.");
      },
      build(),
      say(),
    );
    await pi.say("what is there?");
    expect(refusals()).toHaveLength(2);
    expect(start).not.toHaveBeenCalled();
  });

  it("starts after an answered obj_ask, not after a dismissed one", async () => {
    pi.script(ask(), build(), say());
    await trigger();
    expect(pi.results()).toContainEqual(expect.stringContaining("dismissed"));
    // Their own words, left empty, answer nothing either.
    pi.ui.select.mockResolvedValueOnce(OTHER);
    pi.script(ask(), build(), say());
    await trigger();
    expect(refusals()).toHaveLength(3);
    expect(start).not.toHaveBeenCalled();
    pi.ui.select.mockResolvedValueOnce("1. Small");
    pi.script(ask(), build(), say());
    await trigger();
    expect(start).toHaveBeenCalledOnce();
    expect(refusals()).toHaveLength(3);
  });

  it("starts for /obj start <instructions>", async () => {
    const { outcome, requirements, constraints, design } = objective();
    updateObjective(repo, key, { outcome, requirements, constraints, design });
    saveDecision(repo, key, { ...decision(), id: undefined });
    installPlan(repo, key, saveProposal(repo, key, draft()).number);
    pi.script(build(), say());
    await pi.say("/obj start add a notes file");
    await settled();
    expect(start).toHaveBeenCalledOnce();
  });
});

describe("stopping a build with obj_stop", () => {
  const stop = vi.fn();
  /** A build that runs, as the executor keeps it. */
  const running = () => {
    const [executor] = start.mock.contexts as LoopExecutor[];
    const asked = new AbortController();
    const loop = { key, stop, asked } as unknown as ActiveLoop;
    executor.active.set(key, loop);
    return executor.active;
  };
  beforeEach(async () => {
    stop.mockReset();
    pi.script(build(), say());
    await pi.say("build it");
  });

  it("cancels one only for the user, and lets the model stop one after its phase", async () => {
    running();
    pi.script(call("obj_stop", { mode: "now" }), say());
    await trigger();
    expect(pi.results().at(-1)).toContain("only the user cancels a build");
    expect(stop).not.toHaveBeenCalled();
    pi.script(call("obj_stop", { mode: "after" }), say());
    await trigger();
    expect(stop.mock.calls).toEqual([["after", undefined]]);
    pi.script(call("obj_stop", { mode: "now" }), say());
    await pi.say("Cancel it");
    expect(stop.mock.calls.at(-1)).toEqual(["now", undefined]);
  });

  it("stops none that started after the model decided it", async () => {
    const active = running();
    for (const mode of ["now", "after"]) {
      pi.script(() => {
        // The one it knows of ends, and another begins.
        active.delete(key);
        running();
        return call("obj_stop", { mode });
      }, say());
      await pi.say("Stop it");
      expect(pi.results().at(-1)).toContain("another build started since");
    }
    expect(stop).not.toHaveBeenCalled();
  });

  it("stops no build that was asked for after the model decided it, nor what else runs in a build's place", async () => {
    const active = running();
    const [executor] = start.mock.contexts as LoopExecutor[];
    const since = new AbortController();
    pi.script(() => {
      active.delete(key);
      executor.starting.set(key, since);
      return call("obj_stop", { mode: "now" });
    }, say());
    await pi.say("Stop it");
    expect(pi.results().at(-1)).toContain("another build started since");
    pi.script(call("obj_stop", { mode: "after" }), say());
    await pi.say("Stop it after this phase");
    expect(pi.results().at(-1)).toContain("this one is only starting");
    expect(since.signal.aborted).toBe(false);
    // It is the one meant once the model knew of it.
    pi.script(call("obj_stop"), say());
    await pi.say("Stop it");
    expect(since.signal.aborted).toBe(true);
    expect(executor.starting.size).toBe(0);
  });
});

it("refuses one in the turn a new objective's session starts by itself, until the user asks", async () => {
  await pi.dispose();
  selectObjective(repo, null);
  start.mockClear();
  pi = await startPi({
    cwd: loadObjective(repo, key).worktree,
    // As its hub launches it.
    wire: (api) => {
      const hosted = Object.assign(Object.create(api), {
        getFlag: (name: string) =>
          ({ [OBJECTIVE_FLAG]: key, [BEGIN_FLAG]: true })[name],
      });
      wireOrigin(hosted);
      wireOrca(hosted);
    },
  });
  pi.script(build(), say());
  await vi.waitFor(() => expect(refusals()).toHaveLength(1));
  await settled();
  expect(start).not.toHaveBeenCalled();
  // It is the research that was asked for, and it came once.
  const asked = pi.session.messages.filter((message) =>
    ["user", "custom"].includes(message.role),
  );
  expect(asked.map(({ role }) => role)).toEqual(["custom"]);
  expect(JSON.stringify(asked)).toContain("call obj_research with its key");
  pi.script(build(), say());
  await pi.say("Build it");
  expect(start).toHaveBeenCalledTimes(1);
});
