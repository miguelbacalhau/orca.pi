import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import wireOrigin from "../../../src/session/origin/index.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import {
  type ActiveLoop,
  LoopExecutor,
} from "../../../src/workflows/orca/loop.ts";
import { inspectArchive } from "../../../src/workflows/orca/objective-archive.ts";
import {
  BEGIN_FLAG,
  OBJECTIVE_FLAG,
} from "../../../src/workflows/orca/objective-child.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  executorLock,
  installPlan,
  loadObjective,
  saveDecision,
  saveProposal,
  updateObjective,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  advice,
  shownError,
  refusals as words,
} from "../../../src/workflows/orca/refusals.ts";
import { selectObjective } from "../../../src/workflows/orca/selection.ts";
import type { AgentRequest } from "../../../src/workflows/orca/stage-runner.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";
import { type PiSession, startPi } from "../../session/fixture.ts";
import { fixture, scriptRunner } from "./fixture.ts";
import { decision, draft, objective } from "./objective-fixture.ts";

vi.mock(
  "../../../src/workflows/orca/objective-archive.ts",
  async (original) => {
    const real =
      await original<
        typeof import("../../../src/workflows/orca/objective-archive.ts")
      >();
    return { ...real, inspectArchive: vi.fn(real.inspectArchive) };
  },
);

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
/** Holds the planner back until it resolves. */
let planned: PromiseWithResolvers<void> | undefined;
const start = vi.fn();

const say = (text = "ok") => fauxAssistantMessage(text);
const call = (name: string, args: object = {}) =>
  fauxAssistantMessage([fauxToolCall(name, { objective: key, ...args })]);
const build = () => call("obj_start");
/** Gives the objective a plan, which `/obj start <instructions>` needs. */
const withPlan = () => {
  const { outcome, requirements, constraints, design } = objective();
  updateObjective(repo, key, { outcome, requirements, constraints, design });
  saveDecision(repo, key, { ...decision(), id: undefined });
  installPlan(repo, key, saveProposal(repo, key, draft()).number);
};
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
  vi.mocked(inspectArchive).mockClear();
  planned = undefined;
  start.mockReset().mockResolvedValue({ phases: ["P1"] });
  vi.spyOn(LoopExecutor.prototype, "start").mockImplementation(start);
  pi = await startPi({
    cwd: f.bare.main,
    wire: (api) => {
      wireOrigin(api);
      wireOrca(api, {
        agent: scriptRunner((async (request: AgentRequest) => {
          if (request.stage === "planner") {
            await planned?.promise;
            return draft();
          }
          if (request.stage === "plan-review") return { findings: [] };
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
            faked: [],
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

  it("tells the model of the plan that waits before the words that answer it", async () => {
    const { outcome, requirements, constraints, design } = objective();
    updateObjective(repo, key, { outcome, requirements, constraints, design });
    saveDecision(repo, key, { ...decision(), id: undefined });
    pi.script(call("obj_plan"), say("It plans."));
    await pi.say("plan it");
    const line = "[Orca] The planning is over. Plan 1 is in the chat now";
    const place = (text: string) =>
      pi.session.messages.findIndex((message) =>
        JSON.stringify(message).includes(text),
      );
    // There as the plan is, with no turn and no word of the user's.
    await vi.waitFor(() => expect(place(line)).toBeGreaterThan(0));
    const before = pi.requests.length;
    pi.script(build(), say());
    await pi.say("yes, go");
    expect(place(line)).toBeLessThan(place("yes, go"));
    const request = pi.requests[before];
    expect(request.indexOf(line)).toBeGreaterThan(0);
    expect(request.indexOf(line)).toBeLessThan(request.indexOf("yes, go"));
    expect(start).toHaveBeenCalledOnce();
  });

  it("tells the model again of a plan that waits where /tree left the line behind", async () => {
    const { outcome, requirements, constraints, design } = objective();
    updateObjective(repo, key, { outcome, requirements, constraints, design });
    saveDecision(repo, key, { ...decision(), id: undefined });
    const lines = () =>
      pi.session.messages.filter((message) =>
        JSON.stringify(message).includes("Plan 1 is in the chat now"),
      );
    const leaf = pi.session.sessionManager.getLeafId();
    pi.script(call("obj_plan"), say("It plans."));
    await pi.say("plan it");
    await vi.waitFor(() => expect(lines()).toHaveLength(1));
    await pi.session.navigateTree(leaf as string, {});
    expect(lines()).toHaveLength(1);
    expect(pi.session.messages.at(-1)).toBe(lines()[0]);
    // Back to where it waited, while another is made in its place.
    const waited = pi.session.sessionManager.getLeafId();
    planned = Promise.withResolvers<void>();
    pi.script(call("obj_plan", { feedback: "Other names" }), say("Again."));
    await pi.say("change the names");
    await pi.session.navigateTree(waited as string, {});
    expect(JSON.stringify(pi.session.messages.at(-1))).toContain(
      "[Orca] A plan is being made now, and none waits",
    );
    planned.resolve();
    await vi.waitFor(() =>
      expect(JSON.stringify(pi.session.messages.at(-1))).toContain(
        "Plan 2 is in the chat now",
      ),
    );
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

  it("starts for /obj start <instructions>", async () => {
    withPlan();
    pi.script(build(), say());
    await pi.say("/obj start add a notes file");
    await settled();
    expect(start).toHaveBeenCalledOnce();
  });
});

describe("archiving with obj_archive", () => {
  const archived = () => loadObjective(repo, key).archive;
  const last = () => pi.results().at(-1) ?? "";

  it("archives when the user asked, once the reply is over, and asks nothing", async () => {
    let early: unknown = "not looked at";
    pi.script(call("obj_archive"), () => {
      early = archived();
      return say("It is archived as this ends.");
    });
    await pi.say("archive this");
    expect(early).toBeUndefined();
    await vi.waitFor(() =>
      expect(archived()).toMatchObject({ outcome: "set-aside" }),
    );
    expect(last()).toContain("set aside: it has not landed");
    expect(pi.ui.confirm).not.toHaveBeenCalled();
  });

  it("refuses a turn that no user began, and what holds the objective, and archives nothing later", async () => {
    pi.script(call("obj_archive"), say());
    await trigger();
    expect(last()).toContain(words.archiveNotAsked.model);
    expect(shownError(`No objective typo${advice.whichObjectives}`)).toBe(
      "No objective typo.",
    );
    expect(
      shownError(`park-this is archived${advice.restore} with \`undo\``),
    ).toBe("park-this is archived. /obj archive --undo brings it back.");
    expect(shownError(words.archiveNotAsked.model)).toBe(
      words.archiveNotAsked.user,
    );
    const lock = acquireOwnership(executorLock(repo, key));
    pi.script(call("obj_archive"), say());
    await pi.say("archive this");
    expect(last()).toContain("Not archived: A build of Stream the export runs");
    lock.release();
    pi.script(say());
    await pi.say("fine");
    expect(archived()).toBeUndefined();
  });

  /** That nothing was looked at to be archived, after the `asked` calls were. */
  const untouched = async (asked: number) => {
    await settled();
    // Whatever was begun looks the repository up before this does.
    await pi.say("/obj status");
    expect(inspectArchive).toHaveBeenCalledTimes(asked);
    expect(archived()).toBeUndefined();
  };

  it("archives nothing when the user writes before the reply is over, a command that sends the model something included", async () => {
    pi.script(
      call("obj_archive"),
      async () => {
        await pi.session.steer("no, keep it");
        return say("Archiving.");
      },
      say("Kept."),
    );
    await pi.say("archive this");
    expect(last()).toContain("archived once your reply is over");
    await untouched(1);
    withPlan();
    pi.script(
      call("obj_archive"),
      async () => {
        await pi.say("/obj start add a notes file");
        return say("Archiving.");
      },
      say("Not started."),
    );
    await pi.say("archive this");
    expect(pi.requests.at(-1)).toContain("add a notes file");
    await untouched(2);
  });

  it("archives nothing when the user stops the reply, also while it is asked for again", async () => {
    pi.script(call("obj_archive"), () => {
      void pi.session.abort();
      return say("Archiving.");
    });
    await pi.say("archive this");
    await untouched(1);
    const retries = Promise.withResolvers<void>();
    const unlisten = pi.session.subscribe(({ type }) => {
      if (type === "auto_retry_start") retries.resolve();
    });
    pi.script(
      call("obj_archive"),
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "overloaded",
      }),
      say("Archiving."),
    );
    const said = pi.say("archive this");
    await retries.promise;
    unlisten();
    await pi.session.abort();
    await said;
    await untouched(2);
  });
});

describe("stopping a build with obj_stop", () => {
  const stop = vi.fn();
  /** A build that runs, as the executor keeps it. */
  const running = () => {
    const [executor] = start.mock.contexts as LoopExecutor[];
    const asked = new AbortController();
    const current = () => "P1";
    const accepting = () => false;
    const loop = {
      key,
      stop,
      asked,
      current,
      accepting,
    } as unknown as ActiveLoop;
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

  it("refuses to stop one without being told when, and opens no picker", async () => {
    running();
    pi.script(call("obj_stop"), say());
    await pi.say("Stop it");
    const refused = pi.results().at(-1) ?? "";
    expect(refused).toContain(
      `${words.stopUnsaid.model} It works on P1: after: P1 stops it once that phase is committed, mode now at its next checkpoint, and the phase stays active.`,
    );
    // The user's row says what they can do, never what the model was told to.
    expect(shownError(refused.slice(refused.indexOf("Not stopped")))).toBe(
      words.stopUnsaid.user,
    );
    expect(pi.ui.select).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    pi.script(call("obj_stop", { after: "P1" }), say());
    await pi.say("After this phase");
    expect(stop.mock.calls).toEqual([["after", "P1"]]);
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

it("counts the first turn of a new objective's session as running until Pi has it", async () => {
  await pi.dispose();
  selectObjective(repo, null);
  /** What the first turn looks up is held, and says that it was reached. */
  const held = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  let due = false;
  pi = await startPi({
    cwd: loadObjective(repo, key).worktree,
    wire: (api) => {
      const hosted = Object.assign(Object.create(api), {
        getFlag: (name: string) =>
          ({ [OBJECTIVE_FLAG]: key, [BEGIN_FLAG]: true })[name],
        // The turn is started from there, once the session's own start is over.
        on: (event: string, handler: (...args: unknown[]) => unknown) =>
          api.on(event as "resources_discover", (...args) => {
            if (event === "resources_discover") due = true;
            return handler(...args) as never;
          }),
        exec: async (...args: Parameters<typeof api.exec>) => {
          if (due) {
            reached.resolve();
            await held.promise;
          }
          return api.exec(...args);
        },
      });
      wireOrigin(hosted);
      wireOrca(hosted);
    },
  });
  const said = (status: string) =>
    pi.ui.setStatus.mock.calls.flatMap(([name, text]) =>
      name === status && typeof text === "string" ? [JSON.parse(text)] : [],
    );
  const beside = () =>
    said("orca.pi/beside").map((all: { what: string }[]) =>
      all.map(({ what }) => what),
    );
  const turns = () =>
    pi.session.messages.filter((message) => message.role === "custom").length;
  pi.script(say());
  // Its lookup is under way: the session is idle, and its hub knows better.
  await reached.promise;
  expect(said("orca.pi/objective").map(({ state }) => state)[0]).toBe("owned");
  expect([turns(), pi.session.isStreaming, beside()]).toEqual([
    0,
    false,
    [["its first turn"]],
  ]);
  held.resolve();
  await vi.waitFor(() => expect(beside().at(-1)).toEqual([]));
  expect(turns()).toBe(1);
});
