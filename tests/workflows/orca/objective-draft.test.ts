import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discussing } from "../../../src/session/discuss/api.ts";
import wireDiscuss from "../../../src/session/discuss/index.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import { specChanges } from "../../../src/workflows/orca/objective-draft.ts";
import {
  loadObjective,
  objectiveKeys,
  updateObjective,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  loadedObjective,
  selectObjective,
} from "../../../src/workflows/orca/selection.ts";
import type { AgentRequest } from "../../../src/workflows/orca/stage-runner.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";
import { git } from "../../core/worktree/fixture.ts";
import { type PiSession, startPi } from "../../session/discuss/fixture.ts";
import { fixture, scriptRunner } from "./fixture.ts";
import { objective } from "./objective-fixture.ts";

let pi: PiSession;
let repo: Repository;
let cleanup: () => void;
/** What the drafter answers, and what it was asked. */
let answer: unknown;
let during: () => void;
const asked: AgentRequest[] = [];
/** What git waits for once `script` ran. */
let lookup: (() => Promise<void>) | undefined;
let hold: () => Promise<void>;

beforeEach(async () => {
  const f = await fixture();
  repo = f.repo;
  cleanup = f.bare.cleanup;
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(f.bare.root, "agent"));
  asked.length = 0;
  lookup = undefined;
  during = () => {};
  pi = await startPi({
    cwd: f.bare.main,
    wire: (api) => {
      wireDiscuss(api);
      // Calls another tool and, cancelled, ends without it, as codemode does.
      api.registerTool({
        name: "script",
        label: "script",
        description: "script",
        parameters: Type.Object({}),
        execute: async (_id, _params, signal, _update, ctx) => {
          lookup = hold;
          void ctx
            .executeTool("obj_update", {
              objective: loadedObjective(repo) as string,
              write: { title: "Too late" },
            })
            .catch(() => undefined);
          await new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          return { content: [], details: {} };
        },
      });
      const held = new Proxy(api, {
        get: (target, name) =>
          name === "exec"
            ? async (...args: Parameters<typeof api.exec>) => {
                await lookup?.();
                return target.exec(...args);
              }
            : Reflect.get(target, name),
      });
      wireOrca(held, {
        agent: scriptRunner((async (request: AgentRequest) => {
          asked.push(request);
          during();
          return answer;
        }) as never),
      });
    },
  });
  pi.script(fauxAssistantMessage("Then a rate limiter it is."));
  await pi.say("Let us limit requests");
  await pi.say("/discuss");
});
afterEach(async () => {
  await pi.say("/discuss off");
  await pi.dispose();
  vi.unstubAllEnvs();
  cleanup();
});

/** An objective created by the user, loaded with a written spec. */
async function loaded() {
  answer = { idea: "Limit requests per key" };
  pi.ui.select.mockResolvedValueOnce("Create objective");
  await pi.say("/obj draft");
  const [key] = objectiveKeys(repo);
  selectObjective(repo, key);
  await pi.say(`/obj open ${key}`);
  const { title, outcome, requirements, constraints, design, nonGoals } =
    objective();
  updateObjective(repo, key, {
    title,
    outcome,
    requirements,
    constraints,
    design,
    nonGoals,
  });
  return key;
}

describe("/obj draft", () => {
  it("drafts a new objective's idea from the conversation and creates it once confirmed, without starting research", async () => {
    answer = { idea: "Limit requests per key" };
    await pi.say("/obj draft");
    expect(asked[0]?.stage).toBe("drafter");
    expect(asked[0]?.prompt).toContain("Let us limit requests");
    expect(asked[0]?.prompt).toContain("Then a rate limiter it is.");
    expect(asked[0]?.options.tools).toEqual(["read", "grep", "find", "ls"]);
    expect(pi.ui.select).toHaveBeenLastCalledWith(
      "New objective\n\nLimit requests per key",
      ["Discard", "Create objective"],
      { signal: expect.any(AbortSignal) },
    );
    // Declined, which writes nothing.
    expect(objectiveKeys(repo)).toEqual([]);
    const requests = pi.requests.length;
    pi.ui.select.mockResolvedValueOnce("Create objective");
    await pi.say("/obj draft");
    const [key] = objectiveKeys(repo);
    // It has a session of its own: nothing is loaded here.
    expect(loadedObjective(repo)).toBeUndefined();
    expect(loadObjective(repo, key).idea).toBe("Limit requests per key");
    expect(git(repo.commonDir, "branch", "--list", "feature/*")).toContain(
      "feature/limit-requests-per-key",
    );
    expect(pi.requests).toHaveLength(requests);
    expect(discussing.get()).toBeDefined();
  });

  it("says so when there is nothing to write up", async () => {
    answer = { idea: " " };
    await pi.say("/obj draft");
    expect(pi.said().at(-1)).toBe(
      "The conversation settled on nothing to build.",
    );
    expect(pi.ui.select).not.toHaveBeenCalled();
  });

  it("shows the spec edits it drafted, and saves them once confirmed", async () => {
    const key = await loaded();
    answer = {
      requirements: [{ id: "R1", text: "Deliver a.txt" }, { text: "Log it" }],
    };
    await pi.say("/obj draft");
    const shown = String(pi.ui.select.mock.calls.at(-1)?.at(0));
    expect(shown).toContain("- **R3** (new): Log it");
    expect(shown).toContain("- **R2** (removed): Deliver b.txt");
    expect(loadObjective(repo, key).requirements).toHaveLength(2);
    pi.ui.select.mockResolvedValueOnce("Save edits");
    await pi.say("/obj draft");
    expect(loadObjective(repo, key).requirements).toEqual([
      { id: "R1", text: "Deliver a.txt" },
      { id: "R3", text: "Log it" },
    ]);
  });

  it("asks nothing when the edits change nothing, and saves none over a spec changed meanwhile", async () => {
    const key = await loaded();
    const asks = pi.ui.select.mock.calls.length;
    answer = { title: objective().title };
    await pi.say("/obj draft");
    expect(pi.said().at(-1)).toBe(
      "The conversation settled no change to the spec.",
    );
    expect(pi.ui.select.mock.calls).toHaveLength(asks);
    answer = { title: "Another title" };
    pi.ui.select.mockImplementationOnce(async () => {
      updateObjective(repo, key, { outcome: "Something else" });
      return "Save edits";
    });
    await pi.say("/obj draft");
    expect(pi.said().at(-1)).toContain("changed since the draft was made");
    expect(loadObjective(repo, key).title).toBe(objective().title);
  });

  it("cannot start while the planner runs, nor while an objective is being created", async () => {
    await loaded();
    await pi.say("/discuss off");
    let refused = "";
    const enter = () => {
      void pi.say("/discuss");
      refused = pi.said().at(-1) ?? "";
    };
    during = enter;
    answer = {};
    await pi.say("/obj plan");
    expect(asked.at(-1)?.stage).toBe("planner");
    expect(refused).toContain("/obj plan is still running");
    expect(discussing.get()).toBeUndefined();
    const created = pi.say("/obj new Another idea entirely");
    await pi.say("/discuss");
    expect(pi.said()).toContainEqual(
      expect.stringContaining("/obj new is still running"),
    );
    await created;
    expect(discussing.get()).toBeUndefined();
  });

  it("waits for a tool call its caller left behind, which writes nothing once cancelled", async () => {
    const key = await loaded();
    await pi.say("/discuss off");
    const reached = vi.fn();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    hold = () => {
      reached();
      return gate;
    };
    pi.script(fauxAssistantMessage([fauxToolCall("script", {})]));
    const turn = pi.say("go");
    await vi.waitFor(() => expect(reached).toHaveBeenCalled());
    const entered = pi.say("/discuss");
    await turn;
    await pi.session.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pi.session.isIdle).toBe(true);
    expect(discussing.get()).toBeUndefined();
    release();
    await entered;
    expect(discussing.get()).toBeDefined();
    expect(loadObjective(repo, key).title).toBe(objective().title);
  });

  it("opens an objective without adding its missing worktree back", async () => {
    const key = await loaded();
    const { slug, worktree } = loadObjective(repo, key);
    await pi.say("/obj status");
    git(repo.commonDir, "worktree", "remove", "--force", worktree);
    selectObjective(repo, key);
    await pi.say(`/obj open ${slug}`);
    expect(pi.said()).toContainEqual(
      expect.stringContaining("Its worktree is missing"),
    );
    expect(git(repo.commonDir, "worktree", "list")).not.toContain(worktree);
  });
});

describe("specChanges", () => {
  it("names each entry added, changed or removed, and nothing when none is", () => {
    const prior = objective();
    expect(specChanges(prior, prior)).toBe("");
    expect(
      specChanges(prior, {
        ...prior,
        title: "New title",
        nonGoals: ["No API"],
        constraints: [],
        design: [{ id: "G1", title: "Own name", text: "Other text" }],
      }),
    ).toBe(
      [
        "- **Title** (changed): New title",
        "- **Non-goal** (new): No API",
        "- **Non-goal** (removed): No UI",
        "- **C1** (removed): Write nothing outside a.txt and b.txt",
        "- **G1** (changed): “Own name”: Other text",
      ].join("\n"),
    );
  });

  it("names a new order, and an entry put between others, in every list", () => {
    const [r1, r2] = objective().requirements as [
      { id: string; text: string },
      { id: string; text: string },
    ];
    const point = (id: string) => ({ id, title: id, text: "Text" });
    const prior = {
      ...objective(),
      nonGoals: ["No UI", "No API"],
      constraints: [
        { id: "C1", text: "One" },
        { id: "C2", text: "Two" },
      ],
      design: [point("G1"), point("G2")],
    };
    const changes = (next: Partial<typeof prior>) =>
      specChanges(prior, { ...prior, ...next });
    expect(changes({ requirements: [r2, r1] })).toBe(
      "- **Requirements** (new order): R2 · R1",
    );
    expect(changes({ constraints: prior.constraints.toReversed() })).toBe(
      "- **Constraints** (new order): C2 · C1",
    );
    expect(changes({ design: prior.design.toReversed() })).toBe(
      "- **Design** (new order): G2 · G1",
    );
    expect(changes({ nonGoals: ["No API", "No UI"] })).toBe(
      "- **Non-goals** (new order): No API · No UI",
    );
    expect(changes({ nonGoals: ["No UI", "No UI", "No API"] })).toContain(
      "No UI · No UI · No API",
    );
    const added = { id: "R3", text: "Log it" };
    expect(changes({ requirements: [r1, r2, added] })).toBe(
      "- **R3** (new): Log it",
    );
    expect(changes({ requirements: [added, r1, r2] })).toBe(
      "- **R3** (new): Log it\n- **Requirements** (new order): R3 · R1 · R2",
    );
  });
});
