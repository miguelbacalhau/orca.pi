import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import wireOrigin from "../../../src/session/origin/index.ts";
import { CheckDecisions } from "../../../src/workflows/orca/decisions.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import { LoopExecutor } from "../../../src/workflows/orca/loop.ts";
import { OTHER } from "../../../src/workflows/orca/objective-interview.ts";
import { loadedObjective } from "../../../src/workflows/orca/selection.ts";
import type { AgentRequest } from "../../../src/workflows/orca/stage-runner.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";
import { type PiSession, startPi } from "../../session/discuss/fixture.ts";
import { fixture, scriptRunner } from "./fixture.ts";

/**
 * Who may start a build with `obj_loop`, in a real pi session with a real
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
const build = () => call("obj_loop");
const ask = () =>
  call("obj_ask", {
    question: "Which one?",
    options: [{ label: "Small" }, { label: "Large" }],
  });
const refusals = () =>
  pi.results().filter((r) => r.startsWith("obj_loop: Not started"));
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
  // Creating one starts a turn, which may build no more than any other.
  pi.script(() => {
    key = loadedObjective(repo) as string;
    return build();
  }, say());
  await pi.say("/obj new Stream the export");
  await settled();
  expect(refusals()).toHaveLength(1);
  expect(start).not.toHaveBeenCalled();
});
afterEach(async () => {
  await pi.dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  cleanup();
});

describe("starting a build with obj_loop", () => {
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

  it("starts for /obj loop <instructions>, and for no other turn a command starts", async () => {
    pi.script(build(), say());
    await pi.say("/obj loop add a notes file");
    await settled();
    expect(start).toHaveBeenCalledOnce();
    pi.script(call("obj_update", { write: { outcome: "It streams" } }), say());
    await pi.say("note that");
    pi.script(build(), say());
    await pi.say("/obj interview");
    await settled();
    expect(refusals()).toHaveLength(2);
    expect(start).toHaveBeenCalledOnce();
  });
});
