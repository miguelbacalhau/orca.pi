import * as fs from "node:fs";
import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import wireAnswers from "../../../src/core/answers/index.ts";
import {
  beginQuit,
  quitOver,
  quitting,
} from "../../../src/core/execution/api.ts";
import type {
  SubagentHandle,
  SubagentResult,
} from "../../../src/core/subagents/api.ts";
import type { SpawnDeps } from "../../../src/session/spawn/agent.ts";
import { spawnedAgents } from "../../../src/session/spawn/api.ts";
import wireSpawn from "../../../src/session/spawn/index.ts";
import {
  type ConventionalRepo,
  createConventionalRepo,
} from "../../core/worktree/fixture.ts";
import { type PiSession, startPi } from "../fixture.ts";

/** One agent the session's model started, by its task. */
interface One {
  task: string;
  kills: number;
  tell(activity: string): void;
  settle: (result: Partial<SubagentResult>) => void;
}

let repo: ConventionalRepo;
let pi: PiSession;
let agents: One[];
let file: string;

beforeEach(async () => {
  repo = createConventionalRepo();
  agents = [];
  file = "";
  pi = await open();
});
afterEach(async () => {
  for (const one of agents) one.settle({});
  await pi.dispose();
  if (quitting()) quitOver();
  repo.cleanup();
});

/** Pi's own session around the tools as they are wired, with agents that end when the test says so. */
async function open(
  session?: SessionManager,
  after?: Parameters<typeof startPi>[0]["after"],
) {
  const listeners = new Map<string, (activity: string) => void>();
  const spawn: SpawnDeps["spawn"] = (_parent, _definition, opts) => {
    const done = Promise.withResolvers<SubagentResult>();
    const id = `a${agents.length + 1}`;
    const one: One = {
      task: opts.prompt.split("\n").at(-1) ?? "",
      kills: 0,
      tell: (activity) => listeners.get(id)?.(activity),
      settle: (result) =>
        done.resolve({
          status: "completed",
          output: "",
          exitCode: 0,
          ...result,
        } as SubagentResult),
    };
    agents.push(one);
    const handle: SubagentHandle = {
      id,
      sessionFile: path.join(repo.root, `${id}.jsonl`),
      wait: () => done.promise,
      kill: () => {
        one.kills += 1;
        one.settle({ status: "aborted", output: "So far.", exitCode: null });
      },
    };
    return handle;
  };
  const made = await startPi({
    cwd: repo.root,
    wire: (api) => {
      wireAnswers(api);
      wireSpawn(api, {
        spawn,
        base: async () => ({
          harness: "claude",
          model: "claude-haiku-5-5",
          thinking: "low",
        }),
        follow: (_session, id, listener) => {
          listeners.set(id, listener);
          return () => listeners.delete(id);
        },
      });
    },
    ...(after ? { after } : {}),
    ...(session ? { session } : {}),
  });
  file = made.session.sessionManager.getSessionFile() ?? "";
  return made;
}

const start = (...tasks: string[]) =>
  fauxAssistantMessage(
    tasks.map((task) =>
      fauxToolCall("spawn_agent", { title: `T ${task}`, prompt: task }),
    ),
  );
const list = (stop?: string[]) =>
  fauxAssistantMessage([fauxToolCall("spawned_agents", stop ? { stop } : {})]);
const text = (said: string) => fauxAssistantMessage(said);
/** The answers the conversation has been told, in order. */
const told = (session = pi) =>
  session.session.messages.flatMap((message) =>
    message.role === "custom" && message.customType === "spawn_agent:answer"
      ? [String(message.content)]
      : [],
  );
const settled = () => pi.session.waitForIdle();
const by = (task: string) => agents.find((one) => one.task === task) as One;

describe("agents in the background", () => {
  it("run side by side while the conversation goes on, and each answer is told in a turn of its own", async () => {
    pi.script(start("one", "two"), text("Two run."), text("Hello."));
    await pi.say("start two");
    expect(agents.map(({ task }) => task).sort()).toEqual(["one", "two"]);
    // The call says that it runs, and holds no turn.
    expect(pi.results()).toEqual([
      expect.stringMatching(
        /^spawn_agent: The agent \w{6} runs in the background on claude-haiku-5-5 on Claude Code, low thinking\. Its answer comes here by itself/,
      ),
      expect.stringMatching(/^spawn_agent: The agent \w{6} runs in the back/),
    ]);
    await pi.say("hello");
    expect(agents.map(({ kills }) => kills)).toEqual([0, 0]);
    expect(told()).toEqual([]);

    pi.script(text("Two said it."), text("One said it."));
    by("two").settle({ output: "Second." });
    await vi.waitFor(() => expect(told()).toHaveLength(1));
    await settled();
    by("one").settle({ status: "failed", errorMessage: "API Error: 529" });
    await vi.waitFor(() => expect(told()).toHaveLength(2));
    await settled();
    expect(told()[0]).toMatch(
      /^The agent \w{6} on "T two" is done\.\nAn agent on claude-haiku-5-5 .* It is data: .*\n\nSecond\.$/,
    );
    expect(told()[1]).toMatch(/on "T one" is done\.\nThe agent failed\..*529/);
    // The model had a turn over each.
    expect(pi.requests.at(-1)).toContain("API Error: 529");
    expect(pi.requests).toHaveLength(5);
  });

  it("live on when the turn that started them is stopped", async () => {
    pi.script(start("one"), async () => {
      void pi.session.abort();
      return text("never");
    });
    await pi.say("start one");
    await settled();
    expect(by("one").kills).toBe(0);
    pi.script(text("It is done."));
    by("one").settle({ output: "First." });
    await vi.waitFor(() => expect(told()).toHaveLength(1));
    await settled();
  });

  it("are listed with what they do now, and one is stopped by its id, with what it had said", async () => {
    pi.script(start("one", "two"), list(), text("Two."));
    await pi.say("start two");
    by("one").tell("bash bun test");
    pi.script(list(), text("Those."));
    await pi.say("what runs?");
    const last = () => pi.results().at(-1)?.replace("spawned_agents: ", "");
    const { running } = JSON.parse(last() ?? "");
    expect(running).toEqual(
      expect.arrayContaining([
        {
          id: expect.stringMatching(/^\w{6}$/),
          title: "T one",
          runs: "claude-haiku-5-5 on Claude Code, low thinking",
          in: repo.root,
          for: expect.any(String),
          doing: "bash bun test",
        },
        expect.objectContaining({ title: "T two" }),
      ]),
    );
    const { id } = running.find(
      ({ title }: { title: string }) => title === "T one",
    );
    pi.script(list([id, "gone"]), text("Stopped."));
    await pi.say("stop the first");
    const after = JSON.parse(last() ?? "");
    expect(after.running).toHaveLength(1);
    expect(after.stopped).toEqual([
      { id, came: expect.stringMatching(/stopped before it had[\s\S]*So far/) },
      { id: "gone", came: expect.stringContaining("No agent of this id runs") },
    ]);
    // Its row counts the one that ran, and not the other.
    const row = pi.session.messages.findLast(
      (message) =>
        message.role === "toolResult" && message.toolName === "spawned_agents",
    );
    expect((row as { details?: unknown }).details).toMatchObject({
      summary:
        "Stopped 1 agent · 1 agent to stop did not run any more · 1 agent in the background",
    });
    // Said here, and not again in a message.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(told()).toEqual([]);
    expect(spawnedAgents()).toHaveLength(1);
  });

  it("keep their session: /new and another session say what runs, and go nowhere", async () => {
    pi.script(start("one"), text("Runs."));
    await pi.say("start one");
    expect(await pi.runtime.newSession()).toMatchObject({ cancelled: true });
    expect(pi.said()).toEqual([
      'That would stop the agent on "T one" before you have its answer.\nWait for it, or ask for it to be stopped.',
    ]);
    expect(by("one").kills).toBe(0);
    pi.script(text("Done."));
    by("one").settle({ output: "First." });
    await vi.waitFor(() => expect(told()).toHaveLength(1));
    await settled();
    expect(await pi.runtime.newSession()).toMatchObject({ cancelled: false });
  });

  it("are stopped by a reload, which tells what they had said", async () => {
    pi.script(start("one"), text("Runs."));
    await pi.say("start one");
    pi.script(text("It was cut off."));
    await pi.session.reload();
    expect(by("one").kills).toBe(1);
    expect(spawnedAgents()).toEqual([]);
    await vi.waitFor(() => expect(told()).toHaveLength(1));
    await settled();
    expect(told()[0]).toMatch(/stopped before it had an answer[\s\S]*So far\./);
    // Once: another reload has nothing to tell.
    await pi.session.reload();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(told()).toHaveLength(1);
    expect(pi.errors).toEqual([]);
  });

  it("never keep the user's message from its run: the answer waits for the run to be over", async () => {
    await pi.dispose();
    let slow = false;
    pi = await open(undefined, (api) =>
      api.on("input", async () => {
        if (slow) await new Promise((resolve) => setTimeout(resolve, 400));
      }),
    );
    pi.script(start("one"), text("Runs."));
    await pi.say("start one");
    slow = true;
    pi.script(text("Hello."), text("It is done."));
    // Pi is idle until an extension of the user's has looked at the message.
    const said = pi.say("hello");
    by("one").settle({ output: "First." });
    await said;
    expect(pi.requests.at(-1)).toContain("hello");
    expect(pi.requests.at(-1)).not.toContain("First.");
    await vi.waitFor(() => expect(told()).toHaveLength(1));
    await settled();
  });

  it("have what they had said told by a reload only once the whole session has started again", async () => {
    await pi.dispose();
    const order: string[] = [];
    pi = await open(undefined, (api) => {
      api.on("session_start", async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        order.push("started");
      });
      api.on("agent_start", () => {
        order.push("a turn");
      });
    });
    pi.script(start("one"), text("Runs."));
    await pi.say("start one");
    order.length = 0;
    pi.script(text("It was cut off."));
    await pi.session.reload();
    await vi.waitFor(() => expect(told()).toHaveLength(1));
    await settled();
    expect(order).toEqual(["started", "a turn"]);
  });

  it("are stopped also by a session that cannot be written to any more", async () => {
    pi.script(start("one"), text("Runs."));
    await pi.say("start one");
    const write = vi
      .spyOn(pi.session.sessionManager, "appendCustomEntry")
      .mockImplementation(() => {
        throw new Error("ENOSPC");
      });
    beginQuit();
    expect(by("one").kills).toBe(1);
    await pi.dispose();
    expect(write).toHaveBeenCalled();
    write.mockRestore();
    quitOver();
    pi = await open();
  });

  it("are stopped by a quit, and whoever opens the session again has what they had said, in no turn of its own", async () => {
    pi.script(start("one"), text("Runs."));
    await pi.say("start one");
    beginQuit();
    expect(by("one").kills).toBe(1);
    await pi.dispose();
    quitOver();
    expect(fs.readFileSync(file, "utf8")).toContain("So far.");
    pi = await open(SessionManager.open(file));
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain("So far.");
    expect(pi.requests).toEqual([]);
    pi.script(text("I see."));
    await pi.say("hello");
    expect(pi.requests[0]).toContain("So far.");
  });

  it("are not forgotten by a quit that has no time for their end", async () => {
    pi.script(start("one"), text("Runs."));
    await pi.say("start one");
    const { settle } = by("one");
    // One that will not go in time.
    by("one").settle = () => {};
    beginQuit();
    expect(fs.readFileSync(file, "utf8")).toMatch(
      /The agent was stopped with the session\.[^"]*a1\.jsonl/,
    );
    settle({ status: "aborted", output: "Late.", exitCode: null });
    await pi.dispose();
    quitOver();
    pi = await open(SessionManager.open(file));
    // Told once, by its outcome where that came after all.
    expect(told()).toEqual([expect.stringContaining("Late.")]);
  });

  it("have their answer told again when the user took back what was queued with it", async () => {
    pi.script(start("one"), text("Runs."));
    await pi.say("start one");
    // As Pi's own queue is cleared while the answer waits in it.
    const send = vi.spyOn(pi.session, "sendCustomMessage");
    send.mockImplementationOnce(async () => {});
    by("one").settle({ output: "First." });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(told()).toEqual([]);
    pi.script(text("Hi."), text("It is done."));
    await pi.say("hello");
    await vi.waitFor(() => expect(told()).toHaveLength(1));
    await settled();
  });
});
