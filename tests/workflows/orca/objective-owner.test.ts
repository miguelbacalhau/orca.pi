import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { askedNow } from "../../../src/core/answers/api.ts";
import { probeOwnership } from "../../../src/core/execution/api.ts";
import wireGitCommand from "../../../src/session/git/index.ts";
import wireOrigin from "../../../src/session/origin/index.ts";
import wireWorktrees from "../../../src/session/worktrees/index.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import { LoopExecutor } from "../../../src/workflows/orca/loop.ts";
import {
  executorRefusal,
  ObjectiveOwner,
  sessionLock,
} from "../../../src/workflows/orca/objective-owner.ts";
import { waitingPlan } from "../../../src/workflows/orca/objective-planning.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  executorLock,
  installPlan,
  loadObjective,
  loadPlan,
  objectiveDir,
  planningLock,
  saveDecision,
  saveProposal,
  updateObjective,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  loadedObjective,
  selectObjective,
} from "../../../src/workflows/orca/selection.ts";
import type { AgentRequest } from "../../../src/workflows/orca/stage-runner.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";
import { deadPid, plantLock } from "../../core/execution/fixture.ts";
import { git } from "../../core/worktree/fixture.ts";
import { type PiSession, startPi } from "../../session/fixture.ts";
import { it } from "../../shard.ts";
import { fixture, scriptRunner } from "./fixture.ts";
import { decision, draft, objective } from "./objective-fixture.ts";

/**
 * One owner per objective, in a real pi session: the other session is a real
 * process of its own, holding the lease as an instance there would.
 */
let f: Awaited<ReturnType<typeof fixture>>;
let repo: Repository;
let key: string;
let pi: PiSession | undefined;
const others: ChildProcess[] = [];
/** Ends the spike that runs. */
let endSpike: (() => void) | undefined;

/** The git calls of `/git worktree` that wait, and for what. */
let heldGit:
  | (((args: string[]) => boolean) & { let: Promise<void> })
  | undefined;

const create = async (idea: string) =>
  (
    await createObjectiveWorktree(f.pi, repo, {
      idea,
      base: "main",
      cwd: f.bare.main,
    })
  ).key;
/** Gives the objective what a plan needs. */
const specify = () => {
  const { outcome, requirements, constraints } = objective();
  updateObjective(repo, key, { outcome, requirements, constraints });
  saveDecision(repo, key, { ...decision(), id: undefined });
};
const worktree = (of = key) => loadObjective(repo, of).worktree;
const ownerPid = (of = key) => probeOwnership(sessionLock(repo, of)).owner?.pid;

/** Another session that owns `of`: resolves once it has, or says why not. */
async function other(of = key) {
  const module = JSON.stringify(
    path.resolve("src/workflows/orca/objective-owner.ts"),
  );
  const child = spawn(
    "bun",
    [
      "-e",
      `import { ObjectiveOwner } from ${module};
       let loaded = true;
       const owner = new ObjectiveOwner(() => loaded, () => [], () => ({ name: "night\\nshift", cwd: "/elsewhere" }));
       try { owner.claim(${JSON.stringify(repo)}, ${JSON.stringify(of)}); console.log("owned"); }
       catch (error) { console.log(error.message); }
       process.stdin.on("data", () => { loaded = false; owner.settle(); process.exit(0); });`,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  others.push(child);
  const ended = new Promise<void>((resolve) =>
    child.on("close", () => resolve()),
  );
  const said = await new Promise<string>((resolve) =>
    child.stdout?.once("data", (data) => resolve(String(data).trim())),
  );
  return {
    pid: child.pid as number,
    said,
    leave: () => {
      child.stdin?.write("leave");
      return ended;
    },
    crash: () => {
      child.kill("SIGKILL");
      return ended;
    },
  };
}
/** Lets the crashed owner's last beat grow old. */
function age(lock: string) {
  const old = new Date(Date.now() - 20_000);
  fs.utimesSync(path.join(lock, "owner.json"), old, old);
}

const call = (name: string, args: object = {}) =>
  fauxAssistantMessage([fauxToolCall(name, { objective: key, ...args })]);
const start = async (cwd: string) => {
  pi = await startPi({
    cwd,
    wire: (api) => {
      wireOrigin(api);
      // Its git waits where a test holds it: a removal that is under way.
      const held = Object.create(api, {
        exec: {
          value: async (...args: Parameters<typeof api.exec>) => {
            if (heldGit?.(args[1])) await heldGit.let;
            return api.exec(...args);
          },
        },
      });
      wireWorktrees(held);
      wireGitCommand(held);
      wireOrca(api, {
        agent: scriptRunner((async (request: AgentRequest) => {
          if (request.stage === "planner") return draft();
          if (request.stage === "plan-review") return { findings: [] };
          await new Promise<void>((resolve) => {
            endSpike = resolve;
          });
          return {
            verdict: "yes",
            answer: "Yes",
            tried: [],
            learned: [],
            limits: [],
            faked: [],
          };
        }) as never),
      });
    },
  });
  return pi;
};
/** Loads objective `of` in `session`, as one in its worktree does. */
const load = (session: PiSession, of: string) => {
  selectObjective(repo, of);
  return session.say(`/obj open ${of}`);
};
/** The result of one tool call the model makes. */
const use = async (name: string, args: object = {}) => {
  pi?.script(call(name, args), fauxAssistantMessage("ok"));
  await pi?.say("go on");
  return pi?.results().at(-1) ?? "";
};

beforeEach(async () => {
  f = await fixture();
  repo = f.repo;
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(f.bare.root, "agent"));
  key = await create("Stream the export");
});
afterEach(async () => {
  endSpike?.();
  endSpike = undefined;
  await pi?.dispose();
  pi = undefined;
  for (const child of others.splice(0)) child.kill("SIGKILL");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  f.bare.cleanup();
});

describe("the owner of an objective", () => {
  it("is one of two processes, and the other names it", async () => {
    const [a, b] = await Promise.all([other(), other()]);
    const [winner, loser] = a.said === "owned" ? [a, b] : [b, a];
    expect(winner.said).toBe("owned");
    expect(loser.said).toMatch(/is owned by another|is being taken by/);
    expect(ownerPid()).toBe(winner.pid);
  });

  it("takes it on load, keeps it across every replacement, and leaves it at the end", async () => {
    const session = await start(worktree());
    const lock = sessionLock(repo, key);
    expect(ownerPid()).toBe(process.pid);
    session.script(fauxAssistantMessage("hello"));
    await session.say("hello");
    const replace = {
      fork: () =>
        session.runtime.fork(
          session.session.sessionManager.getLeafId() as string,
          { position: "at" },
        ),
      reload: () => session.session.reload(),
      new: () => session.runtime.newSession(),
      resume: () =>
        session.runtime.switchSession(
          session.session.sessionManager.getSessionFile() as string,
        ),
    };
    for (const [name, run] of Object.entries(replace)) {
      const token = probeOwnership(lock).owner?.token;
      await run();
      // Released and taken again, by an instance that can still write.
      expect(ownerPid(), name).toBe(process.pid);
      expect(probeOwnership(lock).owner?.token, name).not.toBe(token);
      expect(
        await use("obj_update", { write: { title: `After ${name}` } }),
      ).toContain(`After ${name}`);
    }
    // A switch to a worktree of no objective leaves it, and one back takes it.
    await session.say("/git worktree switch main");
    expect(probeOwnership(lock).verdict).toBe("free");
    await session.say(`/git worktree switch ${path.basename(worktree())}`);
    expect(ownerPid()).toBe(process.pid);
    await session.dispose();
    pi = undefined;
    expect(probeOwnership(lock).verdict).toBe("free");
  });

  it("shares a lease an earlier instance of the process left, and releases it", async () => {
    let loaded = true;
    new ObjectiveOwner(
      () => loaded,
      () => [],
      () => ({ cwd: "/" }),
    ).claim(repo, key);
    const next = await create("Sort the list");
    const session = await start(worktree());
    loaded = false;
    expect(
      await use("obj_update", { write: { outcome: "It streams" } }),
    ).toContain("Outcome: It streams");
    await load(session, next);
    expect([ownerPid(), ownerPid(next)]).toEqual([undefined, process.pid]);
  });

  it("goes with a session that ends while its plan waits, which it does all the same", async () => {
    const session = await start(f.bare.main);
    await load(session, key);
    specify();
    await session.say("/obj start");
    // The pass is over: only the question is left, and that is on record.
    expect(fs.existsSync(planningLock(repo, key))).toBe(false);
    const waits = waitingPlan(repo, key);
    await session.session.reload();
    expect(loadedObjective(repo)).toBeUndefined();
    expect(waits).toBeDefined();
    expect(waitingPlan(repo, key)).toEqual(waits);
    expect(loadPlan(repo, key)).toBeUndefined();
    expect(ownerPid()).toBeUndefined();
    expect((await other()).said).toBe("owned");
  });

  it("stays while a loop runs after another objective is loaded, and its worktree with it", async () => {
    let end = () => {};
    vi.spyOn(LoopExecutor.prototype, "start").mockImplementation(
      async function (this: LoopExecutor, _ctx, _repo, of) {
        const done = new Promise<never>((resolve) => {
          end = () => {
            this.active.delete(of);
            resolve(undefined as never);
          };
        });
        const loop = { key: of, title: of, phases: ["P1"], stop: end, done };
        this.active.set(of, loop as never);
        return loop as never;
      },
    );
    const next = await create("Sort the list");
    specify();
    installPlan(repo, key, saveProposal(repo, key, draft()).number);
    const session = await start(f.bare.main);
    await load(session, key);
    await session.say("/obj start");
    await load(session, next);
    // Past the tick that releases what nothing needs.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect([ownerPid(), ownerPid(next)]).toEqual([process.pid, process.pid]);
    expect((await other()).said).toContain("is owned by another Pi session");
    const at = worktree();
    const remove = `/git worktree remove ${path.basename(at)}`;
    await session.say(remove);
    expect(session.errors.at(-1)).toContain("is in use here by its build");
    expect(fs.existsSync(at)).toBe(true);
    end();
    await vi.waitFor(() => expect(ownerPid()).toBeUndefined());
    await session.say(remove);
    expect(fs.existsSync(at)).toBe(false);
  });

  it("moves with /obj open, but stays where this session's work still runs", async () => {
    const next = await create("Sort the list");
    const session = await start(f.bare.main);
    await load(session, key);
    expect(ownerPid()).toBe(process.pid);
    await load(session, next);
    expect([ownerPid(), ownerPid(next)]).toEqual([undefined, process.pid]);
    await load(session, key);
    expect(await use("obj_spike", { question: "Streams?" })).toContain(
      "started",
    );
    await vi.waitFor(() => expect(endSpike).toBeDefined());
    await load(session, next);
    expect(loadedObjective(repo)).toBe(next);
    expect([ownerPid(), ownerPid(next)]).toEqual([process.pid, process.pid]);
    expect((await other()).said).toContain(
      `is owned by another Pi session (pid ${process.pid}, in ${f.bare.main})`,
    );
    endSpike?.();
    await vi.waitFor(() => expect(ownerPid()).toBeUndefined());
    expect(ownerPid(next)).toBe(process.pid);
  });
});

describe("a session that does not own it", () => {
  it("asks what waits for the user once it is the owner, not before", async () => {
    const before = await start(f.bare.main);
    await load(before, key);
    specify();
    await before.say("/obj start");
    await before.dispose();
    const question = waitingPlan(repo, key)?.question as string;
    expect(question).toBeDefined();
    const owner = await other();
    const session = await start(worktree());
    expect(session.said().at(-1)).toContain("is owned by another Pi session");
    expect(askedNow()).toBeUndefined();
    expect(await use("obj_context")).not.toContain(question);
    await owner.leave();
    await use("obj_update", { write: { title: "Mine now" } });
    expect(askedNow()).toBe(question);
    expect(await use("obj_context")).toContain(question);
  });

  it("reads it and changes nothing, until the owner leaves", async () => {
    const owner = await other();
    const session = await start(worktree());
    const refusal = `is owned by another Pi session (pid ${owner.pid}, "night shift" in /elsewhere)`;
    expect(session.said().at(-1)).toContain(refusal);
    expect(await use("obj_context")).toContain(refusal.replaceAll('"', '\\"'));
    // The context that came with the prompt says so too.
    expect(session.requests[0]).toContain(`pid ${owner.pid}`);
    expect(await use("obj_update", { read: "objective" })).toContain(
      '"revisions"',
    );
    await session.say("/obj status");
    expect(session.said().at(-1)).toContain("Stream the export · discussing");
    expect(session.said().at(-1)).toContain(refusal);
    const before = fs.readFileSync(
      path.join(path.dirname(sessionLock(repo, key)), "journal.jsonl"),
      "utf8",
    );
    for (const [name, args] of Object.entries({
      obj_research: {},
      obj_investigate: { kind: "research", question: "Why?" },
      obj_spike: { question: "Streams?" },
      obj_interview: {},
      obj_update: { write: { outcome: "Mine" } },
      obj_decide: { question: "Which?", state: "open" },
      obj_plan: {},
      obj_start: {},
      obj_settle: { id: "x", option: "x", reason: "x", behavior: false },
      obj_stop: { mode: "now" },
      obj_archive: {},
    }))
      expect(await use(name, args), name).toContain(refusal);
    for (const line of [
      "start",
      "start add a file",
      "stop",
      "spike stop S1",
      "archive",
    ]) {
      session.ui.notify.mockClear();
      await session.say(`/obj ${line}`);
      expect(session.said(), line).toEqual([expect.stringContaining(refusal)]);
      expect(session.said()[0]).not.toContain("\n");
    }
    expect(
      fs.readFileSync(
        path.join(path.dirname(sessionLock(repo, key)), "journal.jsonl"),
        "utf8",
      ),
    ).toBe(before);
    expect(session.errors).toEqual([]);

    await owner.leave();
    expect(await use("obj_context")).toContain("the next change made here");
    expect(await use("obj_update", { write: { outcome: "Mine" } })).toContain(
      "Outcome: Mine",
    );
    expect(ownerPid()).toBe(process.pid);
    expect(await use("obj_context")).toContain('"owner": "this session"');
  });

  it("takes over from a crashed owner once its lease is stale, and says how long that is", async () => {
    const owner = await other();
    await owner.crash();
    const session = await start(f.bare.main);
    await load(session, key);
    expect(session.said().at(-1)).toMatch(
      new RegExp(
        `^The previous session \\(pid ${owner.pid}\\) ended while it held objective ${key}, which is being recovered: try again in about 1?\\d s$`,
      ),
    );
    age(sessionLock(repo, key));
    await load(session, key);
    expect(ownerPid()).toBe(process.pid);
    expect(await use("obj_update", { write: { outcome: "Mine" } })).toContain(
      "Outcome: Mine",
    );
  });

  it("tells an executor that died from one that runs", async () => {
    const lock = executorLock(repo, key);
    plantLock(lock, {}, 0);
    expect(executorRefusal(repo, key, "A loop runs")).toBe("A loop runs");
    fs.rmSync(lock, { recursive: true });
    plantLock(lock, { pid: await deadPid() }, 3000);
    expect(executorRefusal(repo, key, "A loop runs")).toMatch(
      /ended while it held the objective's build, which is being recovered: try again in about 12 s/,
    );
  });
});

describe("a command that waits for the model", () => {
  it("decides /obj start's objective, and its owner, once it acts", async () => {
    const owner = await other();
    const session = await start(f.bare.main);
    const before = loadObjective(repo, key);
    let answer: () => void = () => {};
    session.script(async () => {
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return fauxAssistantMessage("ok");
    });
    const turn = session.say("think");
    await vi.waitFor(() => expect(session.requests).toHaveLength(1));
    const line = session.say("/obj start");
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Loaded while the command waits, as an `/obj open` before it does.
    selectObjective(repo, key);
    answer();
    await Promise.all([turn, line]);
    expect(loadObjective(repo, key)).toEqual(before);
    expect(ownerPid()).toBe(owner.pid);
    expect(session.ui.select).not.toHaveBeenCalled();
    expect(session.said().at(-1)).toContain("is owned by another");
  });
});

describe("/git worktree remove", () => {
  it("removes a merely loaded objective's worktree, but not beside a spike or any other work", async () => {
    const session = await start(f.bare.main);
    const at = worktree();
    const remove = `/git worktree remove ${path.basename(at)}`;
    await load(session, key);
    await use("obj_spike", { question: "Streams?" });
    await vi.waitFor(() => expect(endSpike).toBeDefined());
    await session.say(remove);
    expect(session.errors.at(-1)).toContain("is in use here by spike S1");
    endSpike?.();
    await vi.waitFor(async () => {
      await session.say(remove);
      expect(fs.existsSync(at)).toBe(false);
    });
  });

  it("leaves an owned worktree the session is in, then removes it", async () => {
    const at = worktree();
    const session = await start(at);
    await session.say("/git worktree default main");
    await session.say("/git worktree remove");
    expect(session.session.sessionManager.getCwd()).toBe(f.bare.main);
    expect(fs.existsSync(at)).toBe(false);
    expect(ownerPid()).toBeUndefined();
  });

  it("keeps a worktree with uncommitted changes, asks nothing, and holds the objective no longer", async () => {
    const session = await start(f.bare.main);
    const at = worktree();
    fs.writeFileSync(path.join(at, "wip.txt"), "wip");
    await load(session, key);
    await session.say(`/git worktree remove ${path.basename(at)}`);
    expect(session.ui.confirm).not.toHaveBeenCalled();
    expect(session.said().at(-1)).toMatch(
      /^Not removed: .* has 1 uncommitted change, which removing it would discard \(wip\.txt\)\.\n\/git worktree remove \S+ --discard removes it all the same/,
    );
    expect(fs.existsSync(at)).toBe(true);
    await session.say("/obj start");
    expect(session.said().at(-1)).not.toContain("/git worktree remove");
  });

  it("lets nothing start on the objective while it is removed", async () => {
    const session = await start(f.bare.main);
    const at = worktree();
    await load(session, key);
    const go = Promise.withResolvers<void>();
    let reached = false;
    heldGit = Object.assign(
      (args: string[]) => {
        const held = args.includes("worktree") && args.includes("remove");
        reached ||= held;
        return held;
      },
      { let: go.promise },
    );
    try {
      const removal = session.say(`/git worktree remove ${path.basename(at)}`);
      await vi.waitFor(() => expect(reached).toBe(true));
      // Git has not removed it yet, and the objective is held for that long.
      expect(fs.existsSync(at)).toBe(true);
      await session.say("/obj start");
      expect(session.said().at(-1)).toContain(
        "in use here by /git worktree remove",
      );
      go.resolve();
      await removal;
    } finally {
      go.resolve();
      heldGit = undefined;
    }
    expect(fs.existsSync(at)).toBe(false);
    // Once it is over nothing holds the objective.
    await session.say("/obj start");
    expect(session.said().at(-1)).not.toContain("/git worktree remove");
  });

  it("refuses the worktree of an objective another live session owns, from inside it too", async () => {
    const owner = await other();
    const session = await start(f.bare.main);
    const name = path.basename(worktree());
    const at = worktree();
    await session.say(`/git worktree remove ${name}`);
    expect(session.errors.at(-1)).toContain(`(pid ${owner.pid}`);
    await session.say("/git worktree default main");
    await session.say(`/git worktree switch ${name}`);
    await session.say("/git worktree remove");
    expect(session.errors.at(-1)).toContain(`(pid ${owner.pid}`);
    expect(session.session.sessionManager.getCwd()).toBe(at);
    expect(fs.existsSync(at)).toBe(true);
    // A dead owner keeps it until its lease can be taken.
    await owner.crash();
    await session.say("/git worktree switch main");
    await session.say(`/git worktree remove ${name}`);
    expect(session.errors.at(-1)).toContain("which is being recovered");
    expect(fs.existsSync(at)).toBe(true);
    age(sessionLock(repo, key));
    await session.say(`/git worktree remove ${name}`);
    expect(fs.existsSync(at)).toBe(false);
  });

  it("refuses beside a loop of a build that takes no session lease", async () => {
    const at = worktree();
    const remove = `/git worktree remove ${path.basename(at)}`;
    const session = await start(f.bare.main);
    const loop = await other();
    fs.renameSync(sessionLock(repo, key), executorLock(repo, key));
    await session.say(remove);
    expect(session.errors.at(-1)).toContain("has a build running in another");
    expect(ownerPid()).toBeUndefined();
    expect(fs.existsSync(at)).toBe(true);
    await loop.crash();
    age(executorLock(repo, key));
    await session.say(remove);
    expect(fs.existsSync(at)).toBe(false);
  });

  it("refuses a worktree an older objective of the same slug owns too, and holds neither", async () => {
    const at = worktree();
    git(repo.commonDir, "worktree", "remove", at);
    git(repo.commonDir, "branch", "-D", "feature/stream-export");
    // Keys are stamped to the second, and sort by it.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const newer = await create("Stream the export");
    expect([newer > key, worktree(newer)]).toEqual([true, at]);
    const remove = `/git worktree remove ${path.basename(at)}`;
    const session = await start(f.bare.main);
    // Whichever is asked first, the other is let go.
    for (const of of [key, newer]) {
      const owner = await other(of);
      await session.say(remove);
      expect(session.errors.at(-1)).toContain(`(pid ${owner.pid}`);
      expect(fs.existsSync(at)).toBe(true);
      expect(ownerPid(of === key ? newer : key)).toBeUndefined();
      await owner.leave();
    }
    await session.say(remove);
    expect(fs.existsSync(at)).toBe(false);
  });

  it.each([
    [
      "of another version",
      (file: string) => {
        const record = JSON.parse(fs.readFileSync(file, "utf8"));
        fs.writeFileSync(file, JSON.stringify({ ...record, version: 1 }));
      },
    ],
    ["damaged", (file: string) => fs.writeFileSync(file, "{")],
  ])(
    "holds an objective whose record is %s, and removes its worktree once nobody does",
    async (_, spoil) => {
      const at = worktree();
      const file = path.join(objectiveDir(repo, key), "objective.json");
      spoil(file);
      const record = fs.readFileSync(file, "utf8");
      const remove = `/git worktree remove ${path.basename(at)}`;
      const session = await start(f.bare.main);
      const owner = await other();
      await session.say(remove);
      expect(session.errors.at(-1)).toContain(`(pid ${owner.pid}`);
      await owner.leave();
      // A loop of a build that knows no session lease.
      const loop = await other();
      fs.renameSync(sessionLock(repo, key), executorLock(repo, key));
      await session.say(remove);
      expect(session.errors.at(-1)).toContain("has a build running in another");
      expect(ownerPid()).toBeUndefined();
      expect(fs.existsSync(at)).toBe(true);
      await loop.crash();
      age(executorLock(repo, key));
      await session.say(remove);
      expect(fs.existsSync(at)).toBe(false);
      expect(fs.readFileSync(file, "utf8")).toBe(record);
    },
  );
});

describe("a list based on an old read", () => {
  it("is refused until it is read again", async () => {
    await start(worktree());
    const json = (result: string) =>
      JSON.parse(result.slice(result.indexOf("{")));
    // Nothing is lost by the first write, which needs no revision.
    const first = json(
      await use("obj_update", {
        write: { requirements: [{ text: "Stream" }] },
      }),
    );
    expect(Object.keys(first.revisions)).toEqual(["requirements"]);
    // The model gets the id it has to keep, and the scope's ids in its digest.
    expect(first.assigned).toEqual({ requirements: ["R1"] });
    expect(first.digest).toContain("Scope: 1 requirement (R1), ");
    const more = {
      write: { requirements: [{ id: "R1", text: "Stream" }, { text: "Cap" }] },
      revisions: first.revisions,
    };
    const second = json(await use("obj_update", more));
    expect(second.revisions).not.toEqual(first.revisions);
    expect(second.assigned).toEqual({ requirements: ["R2"] });
    const stale = await use("obj_update", {
      ...more,
      write: { ...more.write, outcome: "Lost" },
    });
    expect(stale).toContain(
      'requirements changed since you read it. Read again with obj_update {read: "objective"}',
    );
    expect(await use("obj_update", { write: { requirements: [] } })).toContain(
      "requirements came without its revision",
    );
    const read = json(await use("obj_update", { read: "objective" }));
    expect(read.objective).toMatchObject({
      outcome: "",
      requirements: [{ id: "R1" }, { id: "R2" }],
    });
    expect(read.revisions.requirements).toBe(second.revisions.requirements);
    expect(json(await use("obj_context")).objective.revisions).toEqual(
      read.revisions,
    );
    expect(
      await use("obj_update", {
        write: { requirements: [{ id: "R2", text: "Cap" }] },
        revisions: read.revisions,
      }),
    ).toContain("Scope: 1 requirement (R2), ");
  });

  it("is refused to the second of two writes in one reply, which run in turn", async () => {
    const session = await start(worktree());
    const write = (text: string) =>
      fauxToolCall("obj_update", {
        objective: key,
        write: { requirements: [{ text }] },
      });
    session.script(
      fauxAssistantMessage([write("One"), write("Two")]),
      fauxAssistantMessage("ok"),
    );
    await session.say("both");
    expect(session.results()[1]).toContain("came without its revision");
    expect(loadObjective(repo, key).requirements).toEqual([
      { id: "R1", text: "One" },
    ]);
  });
});
