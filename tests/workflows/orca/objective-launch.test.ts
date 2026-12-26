import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import {
  ExecutionScope,
  ManualRecovery,
} from "../../../src/core/execution/api.ts";
import { RpcChild } from "../../../src/core/rpc/api.ts";
import { readAnnouncement } from "../../../src/workflows/orca/objective-child.ts";
import { conversationFile } from "../../../src/workflows/orca/objective-conversations.ts";
import {
  BUILTIN_EXTENSIONS,
  ORCA_ENTRY,
  sessionArgs,
} from "../../../src/workflows/orca/objective-launch.ts";
import { ObjectiveOwner } from "../../../src/workflows/orca/objective-owner.ts";
import {
  loadObjective,
  objectiveDir,
} from "../../../src/workflows/orca/objective-store.ts";
import { it } from "../../shard.ts";
import {
  alive,
  ENTRY,
  type HostFixture,
  hostFixture,
  PI,
} from "./host-fixture.ts";

let f: HostFixture;
beforeEach(async () => {
  f = await hostFixture();
});
afterEach(() => f.cleanup());

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
/** A copy of Orca as far as Pi can tell: its package, and one command. */
const copyOfOrca = (dir: string, command: string) => {
  write(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "orca.pi", pi: { extensions: ["src/index.ts"] } }),
  );
  write(
    path.join(dir, "src/index.ts"),
    `export default (pi) => pi.registerCommand("${command}", { handler: async () => {} });`,
  );
};
/** The arguments for objective `key`, opened from a hub in `cwd`, and what was reported. */
async function argsFor(key: string, hub: string = f.bare.main, entry = ENTRY) {
  const problems: string[] = [];
  const args = await sessionArgs(f.repo, loadObjective(f.repo, key), {
    entry,
    hub,
    logs: f.logs,
    scope: new ExecutionScope(),
    problem: (message) => problems.push(message),
  });
  return { args, problems };
}
/** Whether some hub is starting the session of objective `key`. */
const launching = (key: string) =>
  fs.existsSync(path.join(objectiveDir(f.repo, key), "launch", "owner.json"));
/** Puts a command `name` first on `PATH` that runs `script`. */
const command = (name: string, script: string) => {
  const bin = path.join(f.agentDir, "bin");
  write(path.join(bin, name), `#!/bin/sh\n${script}\n`);
  fs.chmodSync(path.join(bin, name), 0o755);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
};
/** The commands of `from` in a Pi started with `args` in `cwd`: name and file. */
async function commands(
  cwd: string,
  args: string[],
  from: "extension" | "skill" = "extension",
) {
  const child = new RpcChild({ command: PI, args, cwd, listener: {} });
  try {
    const { commands } = (await child.request({ type: "get_commands" })) as {
      commands: {
        name: string;
        source: string;
        sourceInfo: { path: string };
      }[];
    };
    return commands
      .filter(({ source }) => source === from)
      .map(({ name, sourceInfo }) => [name, sourceInfo.path]);
  } finally {
    await child.stop(5000);
  }
}

describe("the arguments of an objective's session", () => {
  it("load the hub's Orca alone, whatever copies are installed, and every other extension", async () => {
    const key = await f.objective("Two files");
    const objective = loadObjective(f.repo, key);
    const installed = path.join(f.agentDir, "installed");
    copyOfOrca(installed, "global-copy");
    // As this repository is dogfooded: its own package, found through a link.
    copyOfOrca(objective.worktree, "project-copy");
    fs.mkdirSync(path.join(objective.worktree, ".pi"));
    fs.symlinkSync("..", path.join(objective.worktree, ".pi", "extensions"));
    write(
      path.join(f.agentDir, "settings.json"),
      JSON.stringify({
        packages: [installed],
        defaultProvider: "faux",
        defaultModel: "scripted",
      }),
    );
    // An extension of the user's own, which also brings the default model.
    write(
      path.join(f.agentDir, "extensions/mine.ts"),
      `export default (pi) => {
        pi.registerCommand("mine", { handler: async () => {} });
        pi.registerProvider("faux", {
          baseUrl: "http://faux.invalid", apiKey: "faux", api: "openai-completions",
          models: [{ id: "scripted", name: "Scripted", reasoning: false, input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }],
        });
      };`,
    );
    // What Pi finds there on its own is both copies.
    const found = await commands(objective.worktree, [
      ...["--mode", "rpc", "--no-session", "--approve"],
    ]);
    expect(found.map(([name]) => name)).toEqual(
      expect.arrayContaining(["global-copy", "project-copy", "mine", "mcp"]),
    );

    new ProjectTrustStore(f.agentDir).set(objective.worktree, true);
    const loaded = await commands(
      objective.worktree,
      (await argsFor(key, undefined, ORCA_ENTRY)).args,
    );
    const names = loaded.map(([name]) => name);
    expect(names).toEqual(expect.arrayContaining(["mine", "mcp"]));
    expect(names).not.toContain("global-copy");
    expect(names).not.toContain("project-copy");
    // One of each, so no second copy shares the name with a suffix.
    expect(names.filter((name) => name?.startsWith("obj"))).toEqual(["obj"]);
    expect(loaded.find(([name]) => name === "obj")?.[1]).toBe(
      fs.realpathSync(ORCA_ENTRY),
    );
  });

  it("are refused when that Orca is in a worktree of the repository, by its real path", async () => {
    const key = await f.objective("Two files");
    copyOfOrca(f.bare.feature, "x");
    const link = path.join(f.agentDir, "linked");
    fs.symlinkSync(f.bare.feature, link);
    const session = f.hub().open(key, {
      entry: path.join(link, "src/index.ts"),
    });
    await expect(session.ready).rejects.toThrow(
      "This Pi runs Orca from feature, a worktree of this repository",
    );
    expect(session.state.name).toBe("failed");
    // Elsewhere it is not.
    await expect(argsFor(key)).resolves.toBeDefined();
  });

  it("trust the worktree only by a decision the user stored, for it or for the hub's place in the repository", async () => {
    const key = await f.objective("Two files");
    const { worktree } = loadObjective(f.repo, key);
    write(
      path.join(worktree, ".pi/extensions/theirs.ts"),
      "export default () => {};",
    );
    const trusts = async (hub = f.bare.main) => {
      const { args, problems } = await argsFor(key, hub);
      const loads = args.some((arg) => arg.endsWith("theirs.ts"));
      expect(args).toContain(loads ? "--approve" : "--no-approve");
      // Whoever misses them is told once why they are.
      expect(problems).toEqual(
        loads
          ? []
          : [expect.stringContaining(`${worktree} is not trusted. To load`)],
      );
      return loads;
    };
    // What a directory brings now says nothing of what was decided about it.
    write(path.join(f.bare.main, ".pi/settings.json"), "{}");
    expect(await trusts()).toBe(false);
    const file = path.join(f.agentDir, "trust.json");
    expect(fs.existsSync(file)).toBe(false);

    const store = new ProjectTrustStore(f.agentDir);
    store.set(f.bare.main, true);
    expect(await trusts()).toBe(true);
    // One about something else is none about this repository.
    const other = path.join(f.agentDir, "other");
    fs.mkdirSync(other);
    store.set(other, true);
    expect(await trusts(other)).toBe(false);
    store.set(worktree, false);
    expect(await trusts()).toBe(false);
    store.set(f.bare.main, false);
    store.set(worktree, true);
    const decided = fs.readFileSync(file, "utf8");
    expect(await trusts()).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(decided);
  });

  it("load the skills of .claude/skills as a Pi started there does, unless the user distrusts it", async () => {
    const key = await f.objective("Two files");
    const { worktree } = loadObjective(f.repo, key);
    write(
      path.join(worktree, ".claude/skills/play/SKILL.md"),
      "---\nname: play\ndescription: Starts the game.\n---\n",
    );
    const store = new ProjectTrustStore(f.agentDir);
    const offered = async (flags: string[]) => {
      const { args, problems } = await argsFor(key, undefined, ORCA_ENTRY);
      expect(args.filter((arg) => arg.endsWith("approve"))).toEqual(flags);
      expect(problems).toEqual([]);
      const names = (await commands(worktree, args, "skill")).map(
        ([name]) => name,
      );
      return names.includes("skill:play");
    };
    // Nothing decided, and nothing there that Pi would ask about.
    expect(await offered([])).toBe(true);
    store.set(f.bare.main, false);
    expect(await offered(["--no-approve"])).toBe(false);
    store.set(worktree, true);
    expect(await offered(["--approve"])).toBe(true);
  });

  it("are found without installing or running anything, each missing package reported", async () => {
    const key = await f.objective("Two files");
    const ran = path.join(f.agentDir, "ran");
    command("npm", `echo "$@" >> "${ran}"`);
    vi.stubEnv("PI_OFFLINE", "");
    const packages = ["npm:orca-missing", "git:github.com/orca/missing"];
    write(path.join(f.agentDir, "settings.json"), JSON.stringify({ packages }));
    const { problems } = await argsFor(key);
    expect(problems).toEqual(
      packages.map(
        (name) =>
          `Package ${name} is not installed: the session runs without it`,
      ),
    );
    expect(fs.existsSync(ran)).toBe(false);
    expect(fs.existsSync(path.join(f.agentDir, "git"))).toBe(false);
  });

  it("are given up with what looks for them when the session is stopped", async () => {
    const key = await f.objective("Two files");
    const ran = path.join(f.agentDir, "ran");
    command("git", `echo $$ > "${ran}"; exec sleep 600`);
    const first = f.hub().open(key);
    // Stopped at once, it does not even begin.
    await first.stop();
    expect(fs.existsSync(ran)).toBe(false);
    const session = f.hub().open(key);
    await vi.waitFor(() =>
      expect(fs.readFileSync(ran, "utf8")).toMatch(/\d+\n/),
    );
    await session.stop();
    expect(session.state).toEqual({
      name: "exited",
      reason: "Stopped before it started",
    });
    expect(alive(Number(fs.readFileSync(ran, "utf8")))).toBe(false);
    expect(conversationFile(f.logs, key)).toBeUndefined();
  });

  it("let go of the launch and end it, even when what looked for them will not go", async () => {
    const key = await f.objective("Two files");
    const drain = vi
      .spyOn(ExecutionScope.prototype, "drain")
      .mockRejectedValue(
        new ManualRecovery("child process group 7 still exists"),
      );
    try {
      const failed = f.hub().open(key);
      await expect(failed.ready).rejects.toThrow("group 7 still exists");
      await failed.ended;
      expect(failed.state.name).toBe("failed");
      const { host, events, open } = f.hub();
      const stopped = open(key);
      await vi.waitFor(() => expect(launching(key)).toBe(true), {
        interval: 1,
      });
      await stopped.stop();
      await expect(stopped.ready).rejects.toThrow("Stopped before it started");
      expect(host.all()).toEqual([stopped]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "problem",
          message: expect.stringContaining("group 7 still exists"),
        }),
      );
    } finally {
      drain.mockRestore();
    }
    // Another launch gets the lock, and is done with its git once it runs.
    expect(launching(key)).toBe(false);
    const drained = vi.spyOn(ExecutionScope.prototype, "drain");
    const next = f.hub().open(key);
    await next.ready;
    expect(drained).toHaveBeenCalledOnce();
    await next.stop();
    expect(drained).toHaveBeenCalledOnce();
    drained.mockRestore();
  });

  it("fail a start that an extension's question holds up, naming it", async () => {
    const asks = (more: string) =>
      write(
        path.join(f.agentDir, "extensions/asks.ts"),
        `export default (pi) => pi.on("session_start", async (_event, ctx) => {
          ${more}
          await ctx.ui.confirm("Really start?", "");
        });`,
      );
    const why = 'an extension asks "Really start?" as it starts';
    // Pi has nothing else to wait for, and ends.
    asks("");
    await expect(f.hub().open(await f.objective("Ends")).ready).rejects.toThrow(
      `The session ended with code 0: ${why}`,
    );
    // Something keeps it, for good.
    asks("setInterval(() => {}, 1000);");
    const key = await f.objective("Hangs");
    const session = f.hub().open(key, { startMs: 4000 });
    await vi.waitFor(() => expect(session.questions).toHaveLength(1));
    // It owns the objective and says it is set up, but Pi reads nothing.
    expect(session.state.name).toBe("owned");
    const { request } = session.questions[0];
    expect(() => session.answer(request, true)).toThrow("still starting");
    await expect(session.ready).rejects.toThrow(
      `It did not start in time: ${why}`,
    );
    const pid = f.pid(key);
    await session.ended;
    expect(session.state.name).toBe("failed");
    expect(alive(pid)).toBe(false);
  });

  it("make a session that finds its objective taken end before it reads input or writes", async () => {
    const key = await f.objective("Two files");
    const { args } = await argsFor(key);
    const file = f.conversation(key);
    expect(args.at(-1)).toBe(file);
    // A conversation in which something was said.
    const talk = f.hub().open(key);
    await talk.ready;
    await talk.fromUser("Hello");
    await talk.stop();
    const before = fs.readFileSync(file, "utf8");
    expect(before).toContain("Hello");
    // This process takes it after a hub would have looked.
    let needed = true;
    const owner = new ObjectiveOwner(
      () => needed,
      () => [],
      () => ({ cwd: "/" }),
    );
    owner.claim(f.repo, key);
    const said: unknown[] = [];
    const child = new RpcChild({
      command: PI,
      args,
      cwd: loadObjective(f.repo, key).worktree,
      listener: { record: (record) => said.push(readAnnouncement(record)) },
    });
    const sent = [child.prompt("/obj status"), child.prompt("Me too")];
    const results = await Promise.allSettled(sent);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(await child.exited).toMatchObject({ code: 0, how: "unexpected" });
    expect(said).toContainEqual({
      state: "failed",
      reason: expect.stringContaining("is owned by another Pi session"),
    });
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    needed = false;
    owner.settle();
  });

  it("name every built-in extension of the installed Pi", async () => {
    vi.unstubAllEnvs();
    const main = import.meta.resolve("@earendil-works/pi-coding-agent");
    const { builtInExtensions } = (await import(
      pathToFileURL(
        path.join(path.dirname(new URL(main).pathname), "extensions/index.js"),
      ).href
    )) as { builtInExtensions: { name: string }[] };
    expect(builtInExtensions.map(({ name }) => name).sort()).toEqual(
      [...BUILTIN_EXTENSIONS].sort(),
    );
  });
});
