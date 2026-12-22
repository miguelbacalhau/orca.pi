import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { statusColor } from "../../../src/core/footer/status.ts";
import {
  allowInDiscussion,
  discussing,
} from "../../../src/session/discuss/api.ts";
import wireDiscuss from "../../../src/session/discuss/index.ts";
import {
  changes,
  DISCUSS_STATE,
  runChange,
  store,
} from "../../../src/session/discuss/store.ts";
import { type PiOptions, type PiSession, startPi } from "./fixture.ts";

let root: string;
let cwd: string;
const open: PiSession[] = [];
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "discuss-")));
  cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, "notes.txt"), "the notes\n");
});
afterEach(async () => {
  for (const pi of open.splice(0)) await pi.dispose();
  store.set(undefined);
  changes.held = false;
  fs.rmSync(root, { recursive: true, force: true });
});

const ran = vi.fn<(tool: string) => void>();
beforeEach(() => ran.mockReset());
/** A tool of another extension; `run` when it does more than say it ran. */
function tool(
  pi: ExtensionAPI,
  name: string,
  extra: Partial<Parameters<ExtensionAPI["registerTool"]>[0]> = {},
) {
  pi.registerTool({
    name,
    label: name,
    description: name,
    parameters: Type.Object({}, { additionalProperties: true }),
    execute: async () => {
      ran(name);
      return { content: [{ type: "text", text: `${name} ran` }], details: {} };
    },
    ...extra,
  });
}
async function start(options: Partial<PiOptions> = {}) {
  const pi = await startPi({ cwd, wire: wireDiscuss, ...options });
  open.push(pi);
  return pi;
}
type Args = Parameters<typeof fauxToolCall>[1];
const toolCall = (name: string, args: Args = {}) => fauxToolCall(name, args);
const call = (name: string, args: Args = {}) =>
  fauxAssistantMessage([toolCall(name, args)]);
const ON = "Discuss mode is on. The user wants";
const OFF = "Discuss mode is over.";
const count = (text: string | undefined, part: string) =>
  (text ?? "").split(part).length - 1;

describe("discuss mode's tools", () => {
  it("shows the model the reading tools alone, and restores exactly the previous set", async () => {
    const pi = await start({
      before: (api) => {
        tool(api, "touch");
        tool(api, "quiet", { defaultActive: false });
      },
    });
    const before = pi.active();
    expect(before).toEqual(["bash", "edit", "read", "touch", "write"]);
    await pi.say("/discuss");
    expect(discussing.get()?.tools.toSorted()).toEqual(before);
    expect(pi.active()).toEqual(["find", "grep", "ls", "read"]);
    await pi.say("/discuss off");
    expect(discussing.get()).toBeUndefined();
    expect(pi.active()).toEqual(before);
    expect(pi.errors).toEqual([]);
  });

  it("reads, and refuses edit, write, bash and a tool it does not know, even when they are active", async () => {
    const pi = await start({ before: (api) => tool(api, "mcp__lab__run") });
    await pi.say("/discuss");
    // Another extension may activate what it likes; the gate still holds.
    pi.script(
      () => {
        pi.api.setActiveTools([
          "read",
          "edit",
          "write",
          "bash",
          "mcp__lab__run",
        ]);
        return fauxAssistantMessage([toolCall("read", { path: "notes.txt" })]);
      },
      fauxAssistantMessage([
        toolCall("edit", {
          path: "notes.txt",
          edits: [{ oldText: "the", newText: "my" }],
        }),
        toolCall("write", { path: "new.txt", content: "x" }),
        toolCall("bash", { command: "touch made.txt" }),
        toolCall("mcp__lab__run"),
      ]),
      fauxAssistantMessage("ok"),
    );
    await pi.say("go");
    const results = pi.results();
    expect(results[0]).toBe("read: the notes\n");
    expect(results.slice(1)).toHaveLength(4);
    for (const result of results.slice(1))
      expect(result).toMatch(/^(\S+): Discuss mode is on: \1 is refused\./);
    expect(fs.readdirSync(cwd)).toEqual(["notes.txt"]);
    expect(fs.readFileSync(path.join(cwd, "notes.txt"), "utf8")).toBe(
      "the notes\n",
    );
    expect(ran).not.toHaveBeenCalled();
  });

  it("refuses the calls another tool makes through executeTool, and tools that reach others", async () => {
    let nested: { isError: boolean; text: string } | undefined;
    const pi = await start({
      wire: (api) => {
        wireDiscuss(api);
        // Allowed itself, as a reading tool that calls others would be.
        const parameters = Type.Object({});
        api.registerTool(
          allowInDiscussion({
            name: "reader",
            label: "reader",
            description: "reader",
            parameters,
            execute: async (_id, _params, _signal, _update, ctx) => {
              const { isError, result } = await ctx.executeTool("script", {});
              nested = { isError, text: JSON.stringify(result.content) };
              return { content: [], details: {} };
            },
          }),
        );
      },
      before: (api) => {
        // `codemode` exposure: callable by other tools though never active.
        tool(api, "script", { exposure: "codemode" });
        tool(api, "codemode");
        tool(api, "tool_search");
      },
    });
    await pi.say("/discuss");
    expect(pi.active()).toEqual(["find", "grep", "ls", "read", "reader"]);
    pi.script(
      () => {
        pi.api.setActiveTools(["reader", "codemode", "tool_search"]);
        return call("reader");
      },
      fauxAssistantMessage([toolCall("codemode"), toolCall("tool_search")]),
      fauxAssistantMessage("ok"),
    );
    await pi.say("go");
    expect(nested?.isError).toBe(true);
    expect(nested?.text).toContain("Discuss mode is on: script is refused");
    expect(pi.results()[1]).toContain("codemode is refused");
    expect(pi.results()[2]).toContain("tool_search is refused");
    expect(ran).not.toHaveBeenCalled();
  });

  it("does not take an extension's tool for the built-in, or another extension's for ours", async () => {
    const pi = await start({
      wire: (api) => {
        wireDiscuss(api);
        api.registerTool(
          allowInDiscussion({
            name: "ours",
            label: "ours",
            description: "ours",
            parameters: Type.Object({}),
            execute: async () => ({ content: [], details: {} }),
          }),
        );
      },
      before: (api) => {
        tool(api, "read");
        tool(api, "ours");
      },
    });
    await pi.say("/discuss");
    expect(pi.active()).toEqual(["find", "grep", "ls"]);
    // Activated in one request, called in the next.
    pi.script(
      () => {
        pi.api.setActiveTools(["ls", "read", "ours"]);
        return call("ls");
      },
      fauxAssistantMessage([toolCall("read"), toolCall("ours")]),
      fauxAssistantMessage("ok"),
    );
    await pi.say("go");
    expect(pi.results()[1]).toContain("read is refused");
    expect(pi.results()[2]).toContain("ours is refused");
    expect(ran).not.toHaveBeenCalled();
  });

  it("hides a tool registered meanwhile, and leaves it active afterwards", async () => {
    const pi = await start();
    await pi.say("/discuss");
    tool(pi.api, "arrived");
    expect(pi.active()).toContain("arrived");
    pi.script(fauxAssistantMessage("hello"));
    await pi.say("hi");
    expect(pi.active()).toEqual(["find", "grep", "ls", "read"]);
    await pi.say("/discuss off");
    expect(pi.active()).toEqual(["arrived", "bash", "edit", "read", "write"]);
  });

  it("starts no call the model had already issued when it is entered mid-turn", async () => {
    // Loaded after ours, so its handler holds a call our gate let through.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = vi.fn();
    const pi = await start({
      after: (api) => {
        tool(api, "touch");
        api.on("tool_call", async (event) => {
          reached(event.toolName);
          await held;
        });
      },
    });
    pi.script(
      fauxAssistantMessage([
        toolCall("write", { path: "new.txt", content: "x" }),
        toolCall("touch"),
      ]),
      fauxAssistantMessage("never asked"),
    );
    const turn = pi.say("change it");
    await vi.waitFor(() => expect(reached).toHaveBeenCalledWith("write"));
    const entered = pi.say("/discuss");
    release();
    await Promise.all([turn, entered]);
    expect(discussing.get()).toBeDefined();
    expect(fs.existsSync(path.join(cwd, "new.txt"))).toBe(false);
    expect(ran).not.toHaveBeenCalled();
    expect(pi.results()).toHaveLength(2);
    expect(pi.requests).toHaveLength(1);
    expect(pi.said().at(-1)).toContain("The turn in progress was stopped.");
  });
});

describe("what is in flight when it is entered", () => {
  /** A turn whose tool call goes on after an abort, until `release`. */
  async function stubborn() {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pi = await start({
      before: (api) =>
        tool(api, "touch", {
          execute: async () => {
            ran("started");
            await held;
            ran(discussing.get() === undefined ? "before" : "inside");
            return { content: [], details: {} };
          },
        }),
    });
    pi.script(call("touch"), fauxAssistantMessage("never asked"));
    const turn = pi.say("change it");
    await vi.waitFor(() => expect(ran).toHaveBeenCalledWith("started"));
    return { pi, turn, release };
  }

  it("waits for a tool call that does not heed the abort, and lets no change start meanwhile", async () => {
    const { pi, turn, release } = await stubborn();
    const entered = pi.say("/discuss");
    expect(await runChange("/x", async () => ran("x"))).toMatch(/is refused/);
    await pi.say("/discuss");
    expect(pi.said().at(-1)).toMatch(/^Discuss mode starts once/);
    expect(discussing.get()).toBeUndefined();
    release();
    await Promise.all([turn, entered]);
    expect(ran.mock.calls).toEqual([["started"], ["before"]]);
    expect(discussing.get()).toBeDefined();
  });

  it("is not entered when /discuss off is run while it waits", async () => {
    const { pi, turn, release } = await stubborn();
    const entered = pi.say("/discuss");
    await pi.say("/discuss off");
    release();
    await Promise.all([turn, entered]);
    expect(discussing.get()).toBeUndefined();
    expect(await runChange("/x", async () => {})).toBeUndefined();
  });

  it("is refused while a command that changes something runs, whose turn it leaves alone", async () => {
    const pi = await start();
    let finish = () => {};
    const command = runChange(
      "/x go",
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await pi.say("/discuss");
    expect(pi.said().at(-1)).toContain("/x go is still running");
    expect(discussing.get()).toBeUndefined();
    finish();
    await command;
    await expect(
      runChange("/x fails", async () => {
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    await pi.say("/discuss");
    expect(discussing.get()).toBeDefined();
  });
});

describe("discuss mode's shell lines", () => {
  it("refuses ! and !! while it is on", async () => {
    const pi = await start();
    const bash = (excludeFromContext: boolean) =>
      pi.session.extensionRunner.emitUserBash({
        type: "user_bash",
        command: "touch made.txt",
        excludeFromContext,
        cwd,
      });
    expect(await bash(false)).toBeUndefined();
    await pi.say("/discuss");
    for (const hidden of [false, true])
      expect(await bash(hidden)).toEqual({
        result: expect.objectContaining({
          exitCode: 1,
          output: expect.stringContaining("refused in discuss mode"),
        }),
      });
  });
});

describe("what the model and the user are told", () => {
  it("tells the model once on entry and once when it ends", async () => {
    const pi = await start();
    const say = async (text: string) => {
      pi.script(fauxAssistantMessage("ok"));
      await pi.say(text);
      return pi.requests.at(-1);
    };
    expect(count(await say("one"), ON)).toBe(0);
    await pi.say("/discuss");
    expect(count(await say("two"), ON)).toBe(1);
    expect(count(await say("three"), ON)).toBe(1);
    await pi.say("/discuss off");
    const over = await say("four");
    expect(count(over, OFF)).toBe(1);
    expect(count(await say("five"), OFF)).toBe(1);
  });

  it("tells it again after a compaction", async () => {
    const pi = await start();
    await pi.say("/discuss");
    pi.script(fauxAssistantMessage("ok"));
    await pi.say("one");
    pi.script(
      fauxAssistantMessage("a summary"),
      fauxAssistantMessage("a summary"),
    );
    await pi.session.compact();
    pi.script(fauxAssistantMessage("ok"));
    await pi.say("two");
    expect(count(pi.requests.at(-1), ON)).toBe(1);
  });

  it("tells a run in progress that it is over", async () => {
    const pi = await start();
    await pi.say("/discuss");
    pi.script(async () => {
      await pi.say("/discuss off");
      return call("read", { path: "notes.txt" });
    }, fauxAssistantMessage("ok"));
    await pi.say("go");
    expect(count(pi.requests.at(-1), OFF)).toBe(1);
  });

  it("shows a status for as long as it is on, and says when a line changes nothing", async () => {
    const pi = await start();
    const status = () =>
      pi.ui.setStatus.mock.calls.findLast(([key]) => key === "discuss")?.[1];
    expect(status()).toBeUndefined();
    await pi.say("/discuss off");
    expect(pi.said().at(-1)).toMatch(/^Not discussing/);
    await pi.say("/discuss");
    expect(status()).toBe("◆ discussing · changes refused");
    expect(statusColor("discuss", "")).toBe("warning");
    await pi.say("/discuss");
    expect(pi.said().at(-1)).toMatch(/^Already discussing/);
    await pi.runtime.session.reload();
    expect(status()).toBe("◆ discussing · changes refused");
    await pi.say("/discuss off");
    expect(status()).toBeUndefined();
  });
});

describe("the mode across sessions", () => {
  /** A saved session with one exchange before the mode was entered. */
  async function discussed() {
    const pi = await start({ before: (api) => tool(api, "touch") });
    pi.script(fauxAssistantMessage("ok"));
    await pi.say("one");
    const before = pi.active();
    await pi.say("/discuss");
    pi.script(fauxAssistantMessage("ok"));
    await pi.say("two");
    return { pi, before, file: pi.session.sessionFile as string };
  }
  const refusesWrites = async (pi: PiSession) => {
    pi.script(
      call("write", { path: "new.txt", content: "x" }),
      fauxAssistantMessage("ok"),
    );
    const from = pi.requests.length;
    await pi.say("write it");
    expect(fs.existsSync(path.join(cwd, "new.txt"))).toBe(false);
    return pi.requests[from];
  };

  it("holds after a reload, with the previous tools still restored by its end", async () => {
    const { pi, before } = await discussed();
    store.set(undefined);
    await pi.session.reload();
    expect(pi.active()).toEqual(["find", "grep", "ls", "read"]);
    await refusesWrites(pi);
    await pi.say("/discuss off");
    expect(pi.active()).toEqual(before);
    await pi.session.reload();
    expect(discussing.get()).toBeUndefined();
  });

  it("holds when the session is resumed, the model told again, and not in a new session", async () => {
    const { pi, before, file } = await discussed();
    await pi.runtime.newSession();
    expect(discussing.get()).toBeUndefined();
    expect(pi.active()).toEqual(before);
    await pi.runtime.switchSession(file);
    expect(discussing.get()).toBeDefined();
    const request = await refusesWrites(pi);
    expect(count(request, ON)).toBe(2);
    await pi.say("/discuss off");
    expect(pi.active()).toEqual(before);
  });

  it("follows a fork from a message sent before it was entered", async () => {
    const { pi, before } = await discussed();
    const first = pi.session.sessionManager
      .getEntries()
      .find((e) => e.type === "message" && e.message.role === "user");
    const second = pi.session.sessionManager
      .getEntries()
      .findLast((e) => e.type === "message" && e.message.role === "user");
    await pi.runtime.fork(second?.id as string);
    expect(discussing.get()).toBeDefined();
    await pi.runtime.switchSession(
      pi.session.sessionManager.getHeader()?.parentSession as string,
    );
    // Nothing at all is left of the conversation, nor of its entries.
    await pi.runtime.fork(first?.id as string);
    expect(
      pi.session.sessionManager
        .getEntries()
        .filter((e) => e.type === "message" && e.message.role !== "system"),
    ).toEqual([]);
    expect(discussing.get()?.tools.toSorted()).toEqual(before);
    await refusesWrites(pi);
  });

  it("refuses a fork that could not take the mode along", async () => {
    const pi = await start({ session: SessionManager.inMemory(cwd) });
    pi.script(fauxAssistantMessage("ok"));
    await pi.say("one");
    const user = pi.session.sessionManager
      .getEntries()
      .find((e) => e.type === "message" && e.message.role === "user");
    await pi.say("/discuss");
    expect(await pi.runtime.fork(user?.id as string)).toMatchObject({
      cancelled: true,
    });
    expect(pi.said().at(-1)).toContain("would lose discuss mode");
    await pi.say("/discuss off");
    expect(await pi.runtime.fork(user?.id as string)).toMatchObject({
      cancelled: false,
    });
  });

  it("stays on when /tree goes back to before it, hiding the tools of that point again", async () => {
    const { pi } = await discussed();
    const user = pi.session.sessionManager
      .getEntries()
      .find((e) => e.type === "message" && e.message.role === "assistant");
    await pi.session.navigateTree(user?.id as string);
    expect(pi.active()).toEqual(["find", "grep", "ls", "read"]);
    expect(count(await refusesWrites(pi), ON)).toBe(1);
  });

  it("leaves the tools as they were when the session is resumed after it ended, before another request", async () => {
    const { pi, before, file } = await discussed();
    await pi.say("/discuss off");
    await pi.runtime.newSession();
    await pi.runtime.switchSession(file);
    expect(discussing.get()).toBeUndefined();
    expect(pi.active()).toEqual(before);
    // The next request declares them, and a choice made after it stands.
    pi.script(fauxAssistantMessage("ok"));
    await pi.say("three");
    pi.api.setActiveTools(["read"]);
    pi.script(fauxAssistantMessage("ok"));
    await pi.say("four");
    await pi.runtime.newSession();
    await pi.runtime.switchSession(file);
    expect(pi.active()).not.toContain("write");
  });

  it("leaves them so when /tree goes back into a discussion that ended, also on a branch from before it", async () => {
    const { pi, before } = await discussed();
    const answers = () =>
      pi.session.sessionManager
        .getEntries()
        .filter((e) => e.type === "message" && e.message.role === "assistant")
        .map((e) => e.id);
    // Still discussing, on a branch that never saw it begin.
    await pi.session.navigateTree(answers()[0] as string);
    pi.script(fauxAssistantMessage("ok"));
    await pi.say("another way");
    const [, within, aside] = answers();
    await pi.say("/discuss off");
    pi.script(fauxAssistantMessage("ok"));
    await pi.say("after");
    for (const id of [within, aside]) {
      await pi.session.navigateTree(id as string);
      expect(pi.active()).toEqual(before);
    }
  });

  it("keeps the last state in the session file", async () => {
    const { pi, before, file } = await discussed();
    const states = () =>
      SessionManager.open(file)
        .getEntries()
        .flatMap((e) =>
          e.type === "custom" && e.customType === DISCUSS_STATE ? [e.data] : [],
        );
    expect(states()).toEqual([{ on: true, tools: expect.any(Array) }]);
    expect((states()[0] as { tools: string[] }).tools.toSorted()).toEqual(
      before,
    );
    await pi.say("/discuss off");
    expect(states().at(-1)).toMatchObject({ on: false });
  });
});
