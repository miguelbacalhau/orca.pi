import * as fs from "node:fs";
import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandDefinition } from "../src/core/modal/api.ts";
import { targetOf } from "../src/core/modal/room.ts";
import wireEntry from "../src/index.ts";
import { discussing } from "../src/session/discuss/api.ts";
import { type BareRepo, createBareRepo, git } from "./core/worktree/fixture.ts";
import { type PiSession, startPi } from "./session/discuss/fixture.ts";

/**
 * Discuss mode over the whole extension, in a real pi session: what each
 * tool and command the root entry registers does while it is on.
 */
let repo: BareRepo;
let pi: PiSession;
beforeEach(async () => {
  repo = createBareRepo();
  vi.stubEnv("ORCA_CLAUDE_PROVIDER", "");
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(repo.root, "agent"));
  pi = await startPi({ cwd: repo.main, wire: wireEntry });
});
afterEach(async () => {
  await pi.say("/discuss off");
  await pi.dispose();
  vi.unstubAllEnvs();
  repo.cleanup();
});

const READS = ["find", "grep", "ls", "read"];
/** Everything a refused command could have changed. */
const state = () => ({
  refs: git(repo.commonDir, "for-each-ref"),
  config: fs.readFileSync(path.join(repo.commonDir, "config"), "utf8"),
  status: git(repo.main, "status", "--porcelain"),
  root: fs.readdirSync(repo.root).sort(),
});

/** The command lines that change something, one for each verb that does. */
const REFUSED = [
  "/worktree add feature/y",
  "/worktree default feature",
  "/worktree remove feature",
  "/worktree merge feature",
  "/worktree init",
  "/commit a message",
  "/pr create",
  "/pr ready",
  "/pr #12 ready",
  "/orca init",
  "/orca doctor",
  "/orca config",
  "/orca config default fake/other",
  "/obj new an idea",
  "/obj interview",
  "/obj plan",
  "/obj loop",
  "/obj sync",
  "/obj spike stop S1",
  "/obj archive",
  "/obj archive --undo",
];

describe("discuss mode over the whole extension", () => {
  it("lets the model see and call Orca's reading tools only", async () => {
    const before = pi.active();
    const registered = pi.api.getAllTools().map((tool) => tool.name);
    const refused = registered.filter(
      (name) =>
        ![...READS, "obj_ask", "obj_context", "obj_update"].includes(name),
    );
    for (const name of [
      "obj_research",
      "obj_investigate",
      "obj_spike",
      "obj_interview",
      "obj_decide",
      "obj_plan",
      "obj_loop",
      "obj_choose",
      "obj_stop",
    ])
      expect(refused).toContain(name);
    await pi.say("/discuss");
    expect(pi.active()).toEqual(
      [...READS, "obj_ask", "obj_context", "obj_update"].sort(),
    );
    // Asked of the handlers themselves, as pi asks them for every call.
    const gate = (toolName: string, input = {}) =>
      pi.session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolCallId: "call",
        toolName,
        input,
      } as never);
    for (const name of refused)
      expect(await gate(name), name).toMatchObject({
        block: true,
        reason: expect.stringContaining(
          `Discuss mode is on: ${name} is refused`,
        ),
      });
    for (const name of [...READS, "obj_ask", "obj_context"])
      expect(await gate(name), name).toBeUndefined();
    expect(
      await gate("obj_update", { objective: "k", read: "objective" }),
    ).toBeUndefined();
    expect(
      await gate("obj_update", { objective: "k", write: { title: "New" } }),
    ).toMatchObject({
      block: true,
      reason: expect.stringContaining("obj_update may only read"),
    });
    await pi.say("/discuss off");
    expect(pi.active()).toEqual(before);
    expect(await gate("obj_plan")).toBeUndefined();
  });

  it.each(REFUSED)("refuses %s", async (line) => {
    await pi.say("/discuss");
    const before = state();
    await pi.say(line);
    expect(pi.said().at(-1)).toMatch(/ is refused in discuss mode/);
    expect(state()).toEqual(before);
  });

  it("covers every verb: each is refused above or named here as changing nothing", async () => {
    const reads = {
      worktree: ["switch", "help"],
      pr: ["show", "comments", "checks", "web", "refresh", "help"],
      orca: ["help"],
      obj: ["draft", "open", "close", "stop", "status", "help"],
    };
    for (const [name, verbs] of Object.entries(reads)) {
      const all = modalCommand(name).verbs?.()?.names ?? [];
      const refused = REFUSED.flatMap((line) => {
        const [command, first, second] = line.split(" ");
        if (command !== `/${name}`) return [];
        return [first?.startsWith("#") ? second : first];
      });
      expect([...new Set([...refused, ...verbs])].sort()).toEqual(
        [...all].sort(),
      );
    }
  });

  it("refuses the modal aliases, and a mode key, which sends the same line", async () => {
    await pi.say("/discuss");
    const before = state();
    for (const [alias, args] of [
      ["worktree", "add feature/y"],
      ["wt", "remove feature"],
      ["pr", "create"],
      ["orca", "init"],
      ["obj", "new an idea"],
    ] as const) {
      const from = pi.said().length;
      modalCommand(alias).execute(
        args,
        {} as never,
        targetOf(undefined, () => {}),
      );
      await vi.waitFor(() =>
        expect(pi.said().slice(from)).toEqual([
          expect.stringMatching(/ is refused in discuss mode/),
        ]),
      );
    }
    const from = pi.said().length;
    // How the git and obj modes' hosts dispatch a key.
    pi.api.sendUserMessage("/commit", { expandPromptTemplates: true });
    await vi.waitFor(() =>
      expect(pi.said().slice(from)).toEqual([
        expect.stringMatching(/^\/commit is refused in discuss mode/),
      ]),
    );
    expect(state()).toEqual(before);
    modalCommand("discuss").execute(
      "off",
      {} as never,
      targetOf(undefined, () => {}),
    );
    await vi.waitFor(() => expect(discussing.get()).toBeUndefined());
  });

  it("still runs the reading verbs, and /obj stop", async () => {
    await pi.say("/discuss");
    for (const [line, answer] of [
      ["/worktree default", /default/i],
      ["/obj stop", /No (loop|objective)/i],
      ["/obj status", /No objective/i],
      ["/obj help", /\/obj new/],
    ] as const) {
      const from = pi.said().length;
      await pi.say(line);
      const said = pi.said().slice(from).join("\n");
      expect(said, line).toMatch(answer);
      expect(said, line).not.toContain("refused in discuss mode");
    }
  });

  it("is refused while a command is under way, which then finishes outside it", async () => {
    fs.writeFileSync(path.join(repo.main, "new.txt"), "x\n");
    const commit = pi.say("/commit a message");
    await pi.say("/discuss");
    expect(pi.said().at(-1)).toContain("/commit is still running");
    expect(discussing.get()).toBeUndefined();
    await commit;
    expect(git(repo.main, "log", "-1", "--format=%s")).toContain("a message");
    const remove = pi.say("/worktree remove feature");
    await pi.say("/discuss");
    expect(pi.said()).toContainEqual(
      expect.stringContaining("/worktree remove is still running"),
    );
    await remove;
    expect(fs.existsSync(repo.feature)).toBe(false);
    await pi.say("/discuss");
    expect(discussing.get()).toBeDefined();
  });

  it("is refused while a worktree switch is under way, which would leave it behind", async () => {
    let release = () => {};
    const closing = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    pi.api.on("session_shutdown", closing);
    const moved = pi.say("/worktree switch feature");
    await vi.waitFor(() => expect(closing).toHaveBeenCalled());
    await pi.say("/discuss");
    expect(pi.said().at(-1)).toContain("the worktree switch is still running");
    release();
    await moved;
    expect(pi.runtime.cwd).toBe(repo.feature);
    expect(discussing.get()).toBeUndefined();
  });

  it("goes with the session into another worktree, conversation or none", async () => {
    await pi.say("/discuss");
    await pi.say("/worktree switch feature");
    expect(pi.runtime.cwd).toBe(repo.feature);
    expect(discussing.get()).toBeDefined();
    expect(pi.active()).toEqual(expect.not.arrayContaining(["write"]));
    pi.script(
      fauxAssistantMessage([
        fauxToolCall("write", { path: "made.txt", content: "x" }),
      ]),
      fauxAssistantMessage("ok"),
    );
    await pi.say("write it");
    expect(fs.existsSync(path.join(repo.feature, "made.txt"))).toBe(false);
    await pi.say("/worktree switch main");
    expect(pi.runtime.cwd).toBe(repo.main);
    expect(discussing.get()).toBeDefined();
    await pi.say("/discuss off");
    expect(pi.active()).toEqual(expect.arrayContaining(["write", "obj_plan"]));
  });
});

/** The `:name` command as the modal registry holds it. */
function modalCommand(name: string): CommandDefinition {
  const registry = (
    globalThis as Record<
      symbol,
      { commands: Map<string, CommandDefinition> } | undefined
    >
  )[Symbol.for("orca.pi/modal-registry")];
  const command = registry?.commands.get(name);
  if (command === undefined) throw new Error(`:${name} is not registered`);
  return command;
}
