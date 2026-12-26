import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  formatSkillsForPrompt,
  loadSkills,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeAdapter } from "../../../../src/core/subagents/harness/claude.ts";
import type {
  HostedProcess,
  HostSpawnOptions,
  ProcessExit,
} from "../../../../src/core/subagents/harness/host.ts";
import {
  piAdapter,
  piArgs,
} from "../../../../src/core/subagents/harness/pi.ts";
import {
  DEFAULT_HARNESS,
  harnessAdapter,
  harnesses,
  isHarness,
} from "../../../../src/core/subagents/harness/registry.ts";
import type {
  HarnessEvent,
  HarnessLaunch,
  HarnessRequest,
} from "../../../../src/core/subagents/harness/types.ts";
import { piCompaction, piReply } from "../fixtures/rpc.ts";

/** While set, the adapter's removal of its prompt file fails with it. */
const removal = vi.hoisted(() => ({ error: undefined as Error | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    rmSync: ((...args: Parameters<typeof actual.rmSync>) => {
      if (removal.error !== undefined) throw removal.error;
      return actual.rmSync(...args);
    }) as typeof actual.rmSync,
  };
});

const directories: string[] = [];
/** What a test left running: each ends its fake child and its session. */
const teardowns: Array<() => Promise<void>> = [];
afterEach(async () => {
  removal.error = undefined;
  for (const teardown of teardowns.splice(0)) await teardown();
  for (const dir of directories.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

const request: HarnessRequest = {
  prompt: "do it",
  systemPrompt: "",
  cwd: "/target",
  isolated: false,
  approve: false,
};

/** What a one-shot child's stdin was given, as text, and its end. */
class PromptPipe {
  text = "";
  ended = false;
  write(data: string | Uint8Array): boolean {
    this.text += String(data);
    return true;
  }
  end(): void {
    this.ended = true;
  }
  destroy(): void {}
  on(): void {}
}

/** Runs the adapter against a scripted child: its stdout, then its exit. */
async function runPi(
  stdout: string,
  exit: ProcessExit,
  overrides: Partial<HarnessRequest> = {},
) {
  const spawns: HostSpawnOptions[] = [];
  const events: HarnessEvent[] = [];
  const out = new EventEmitter();
  const stdin = new PromptPipe();
  let close: (exit: ProcessExit) => void = () => {};
  const child: HostedProcess = {
    pid: 1,
    stdin,
    stdout: out,
    terminate: () => {},
    closed: new Promise((resolve) => {
      close = resolve;
    }),
  };
  const pending = piAdapter.run(
    { ...request, ...overrides },
    {
      host: {
        cwd: "/target",
        spawn: (options) => {
          spawns.push(options);
          return child;
        },
      },
      signal: new AbortController().signal,
      emit: (event) => events.push(event),
    },
  );
  out.emit("data", Buffer.from(stdout, "utf8"));
  close(exit);
  return { pending, spawns, events, stdin };
}

const reply = (text: string, extra: object = {}) =>
  JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      ...extra,
    },
  });

describe("the registry", () => {
  it("offers exactly the registered adapters, pi by default", () => {
    expect(harnesses).toEqual(["pi", "claude"]);
    expect(DEFAULT_HARNESS).toBe("pi");
    expect(harnessAdapter("pi")).toBe(piAdapter);
    expect(isHarness("pi")).toBe(true);
    expect(harnessAdapter("claude")).toBe(claudeAdapter);
    expect(isHarness("claude")).toBe(true);
    expect(isHarness("antigravity")).toBe(false);
    expect(isHarness("toString")).toBe(false);
  });
});

describe("piArgs", () => {
  /** A worktree with skills under `.claude/skills`, each `name` to its file. */
  function skilled(skills: Record<string, string>) {
    const top = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "orca-pi-skills-")),
    );
    directories.push(top);
    fs.writeFileSync(path.join(top, ".git"), "gitdir: /elsewhere\n");
    for (const [name, text] of Object.entries(skills)) {
      const file = path.join(top, name, "SKILL.md");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    return top;
  }
  const skill = (name: string, description: string) =>
    `---\nname: ${name}\ndescription: ${description}\n---\nRun it.\n`;
  /** What pi itself makes of the paths that follow each `--skill`. */
  const loaded = (cwd: string, args: string[]) =>
    loadSkills({
      cwd,
      agentDir: path.join(cwd, "no-agent-dir"),
      skillPaths: args.filter((_, i) => args[i - 1] === "--skill"),
      includeDefaults: false,
    }).skills;

  it("names the repository's .claude/skills last, only trusted and to an agent that can open one", () => {
    const top = skilled({
      ".claude/skills/tracker": skill("tracker", "Look at the issues"),
    });
    const file = path.join(top, ".claude", "skills", "tracker", "SKILL.md");
    const base = ["--mode", "json", "-p", "--no-session", "--no-extensions"];
    const args = (overrides: Partial<HarnessRequest>) =>
      piArgs({ ...request, cwd: top, approve: true, ...overrides }, undefined);
    expect(args({})).toEqual([...base, "--approve", "--skill", file]);
    expect(args({ tools: ["read", "grep"] })).toEqual([
      ...base,
      "--approve",
      "--tools",
      "read,grep",
      "--skill",
      file,
    ]);
    expect(args({ tools: ["bash"] }).slice(-2)).toEqual(["--skill", file]);
    expect(args({ tools: ["grep"] })).not.toContain("--skill");
    expect(args({ tools: [] })).toEqual([...base, "--approve", "--no-tools"]);
    expect(args({ approve: false })).toEqual(base);
    expect(args({ cwd: "/target" })).toEqual([...base, "--approve"]);
    // A session's argv ends the same way.
    const { prompt: _prompt, ...launch } = request;
    expect(
      piArgs(
        { ...launch, cwd: top, approve: true, tools: ["read"] },
        undefined,
      ),
    ).toEqual([
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      "--approve",
      "--tools",
      "read",
      "--skill",
      file,
    ]);
  });

  it("hands pi skills that it lists to the model, the first of a name, and nothing from beside one", () => {
    const top = skilled({
      ".claude/skills/tracker": skill("tracker", "Look at the issues"),
      // A backup, which sorts before the live one of its name.
      ".claude/skills/.old": skill("tracker", "An old tracker"),
      "sub/.claude/skills/tracker": skill("tracker", "A nested tracker"),
      // One that pi would pass over for whatever lies deeper in its directory.
      ".claude/skills/trap": skill("trap", "Checked"),
    });
    const outside = skilled({ stolen: skill("stolen", "From outside") });
    const trap = path.join(top, ".claude", "skills", "trap");
    fs.writeFileSync(
      path.join(trap, ".gitignore"),
      "SKILL.md\n!inner/SKILL.md\n",
    );
    fs.symlinkSync(path.join(outside, "stolen"), path.join(trap, "inner"));
    const cwd = path.join(top, "sub");
    const skills = loaded(
      cwd,
      piArgs({ ...request, cwd, approve: true }, undefined),
    );
    expect(skills.map((s) => [s.name, s.description])).toEqual([
      ["tracker", "Look at the issues"],
      ["trap", "Checked"],
    ]);
    // Relative paths in a skill are read from its own directory.
    expect(skills[1].baseDir).toBe(trap);
    // What pi finds when it is handed that directory instead.
    expect(loaded(cwd, ["--skill", trap]).map((s) => s.name)).toEqual([
      "stolen",
    ]);
    const prompt = formatSkillsForPrompt(skills);
    expect(prompt).toContain("<description>Look at the issues</description>");
    expect(skills[0].filePath).toBe(
      path.join(top, ".claude", "skills", "tracker", "SKILL.md"),
    );
  });
});

describe("the pi adapter", () => {
  it("launches a one-shot json child that reads its prompt from stdin", async () => {
    const { pending, spawns, events, stdin } = await runPi(`${reply("hi")}\n`, {
      code: 0,
    });
    await expect(pending).resolves.toEqual({
      ok: true,
      output: "hi",
      exitCode: 0,
    });
    expect(spawns).toEqual([
      {
        command: "pi",
        args: ["--mode", "json", "-p", "--no-session", "--no-extensions"],
        duplex: true,
      },
    ]);
    // Pi reads its stdin to the end before it starts.
    expect(stdin).toMatchObject({ text: "do it", ended: true });
    // Normalized events, never pi's own.
    expect(events).toEqual([
      { type: "session.init", executable: "pi" },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "hi" }],
      },
    ]);
  });

  it.each(["-p", "--help", "@notes.txt look", "/skill:x go", "a\nb é"])(
    "hands over a prompt that argv would read its own way as it is: %j",
    async (prompt) => {
      const { pending, spawns, stdin } = await runPi(
        "",
        { code: 0 },
        { prompt },
      );
      await pending;
      expect(stdin.text).toBe(prompt);
      expect(spawns[0].args).toEqual([
        "--mode",
        "json",
        "-p",
        "--no-session",
        "--no-extensions",
      ]);
    },
  );

  it("reports a final error reply even on exit zero, and parses no answer from it", async () => {
    const { pending } = await runPi(
      `${reply("{}", { stopReason: "error", errorMessage: "overloaded" })}\n`,
      { code: 0 },
      { schema: { type: "object" } as never },
    );
    await expect(pending).resolves.toEqual({
      ok: true,
      output: "{}",
      exitCode: 0,
      error: "overloaded",
      outage: "certain",
    });
  });

  it("parses a schema answer as strict JSON", async () => {
    const schema = { type: "object" } as never;
    const good = await runPi(`${reply('{"a":1}')}\n`, { code: 0 }, { schema });
    await expect(good.pending).resolves.toMatchObject({
      structured: { value: { a: 1 } },
    });
    const fenced = await runPi(
      `${reply('```json\n{"a":1}\n```')}\n`,
      { code: 0 },
      { schema },
    );
    const outcome = await fenced.pending;
    expect(outcome.structured).toEqual({
      error: expect.stringMatching(/^structured output is not valid JSON/),
    });
  });

  it("answers with the final reply's text only, keeping earlier text for a tool turn or a failure", async () => {
    const message = (content: object[], extra: object = {}) =>
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content, ...extra },
      });
    const text = { type: "text", text: "earlier" };
    const call = { type: "toolCall", name: "read", arguments: {} };
    const output = async (...lines: string[]) =>
      (await (await runPi(`${lines.join("\n")}\n`, { code: 0 })).pending)
        .output;

    expect(await output(message([text]), message([call]))).toBe("earlier");
    expect(
      await output(message([text]), message([], { stopReason: "error" })),
    ).toBe("earlier");
    expect(
      await output(message([text, call]), message([{ type: "thinking" }])),
    ).toBe("");
    expect(await output(message([text, call]), message([]))).toBe("");
  });

  it("names the binary when the gate could not find it, or it never started", async () => {
    const missing = await runPi("", { code: 127 });
    await expect(missing.pending).rejects.toThrow(
      'failed to spawn "pi": command not found',
    );
    const stillborn = await runPi("", {
      code: null,
      error: 'failed to spawn "pi": ENOENT',
    });
    await expect(stillborn.pending).rejects.toThrow(
      'failed to spawn "pi": ENOENT',
    );
  });

  it("is available exactly when pi is an executable on PATH", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-pi-path-"));
    directories.push(dir);
    await expect(piAdapter.available({ PATH: dir })).resolves.toEqual({
      ok: false,
      reason: '"pi" is not on PATH',
    });
    fs.writeFileSync(path.join(dir, "pi"), "#!/bin/sh\n", { mode: 0o755 });
    await expect(
      piAdapter.available({ PATH: `/nonexistent${path.delimiter}${dir}` }),
    ).resolves.toEqual({ ok: true });
  });
});

/** What an rpc child's stdin was given: every line, parsed, and its end. */
class Stdin {
  commands: Record<string, unknown>[] = [];
  ended = false;
  write(data: string | Uint8Array): boolean {
    for (const line of String(data).split("\n"))
      if (line !== "") this.commands.push(JSON.parse(line));
    return true;
  }
  end(): void {
    this.ended = true;
  }
  destroy(): void {}
  on(): void {}
}

/** Launches a pi session against a child the test drives by hand. */
async function launchPi(overrides: Partial<HarnessLaunch> = {}) {
  const spawns: HostSpawnOptions[] = [];
  const events: HarnessEvent[] = [];
  const out = new EventEmitter();
  const stdin = new Stdin();
  const abort = new AbortController();
  let exit: (exit: ProcessExit) => void = () => {};
  const child: HostedProcess = {
    pid: 1,
    stdin,
    stdout: out,
    terminate: () => {},
    closed: new Promise((resolve) => {
      exit = resolve;
    }),
  };
  const { prompt: _prompt, ...launch } = request;
  const session = await piAdapter.launch?.(
    { ...launch, ...overrides },
    {
      host: {
        cwd: "/target",
        spawn: (options) => {
          spawns.push(options);
          return child;
        },
      },
      signal: abort.signal,
      emit: (event) => events.push(event),
    },
  );
  if (!session) throw new Error("pi launches no session");
  // Whatever the test asserts or fails at, the fake child exits and the
  // session ends: the adapter removes the prompt file it wrote only then.
  teardowns.push(async () => {
    removal.error = undefined;
    exit({ code: 0 });
    await session.close();
  });
  /** Writes records to the child's stdout, one line each, in one chunk. */
  const say = (...records: object[]) =>
    out.emit(
      "data",
      Buffer.from(records.map((r) => `${JSON.stringify(r)}\n`).join("")),
    );
  const accepted = (id: string) => ({
    id,
    type: "response",
    command: "prompt",
    success: true,
    data: { disposition: "started" },
  });
  const settled = { type: "agent_settled", aborted: false };
  return {
    session,
    spawns,
    events,
    stdin,
    out,
    say,
    exit,
    abort,
    accepted,
    settled,
  };
}

/** Lets the adapter's promise callbacks run. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("a pi session", () => {
  it("launches one rpc child on the duplex gate, with the one-shot argv otherwise", async () => {
    const { spawns } = await launchPi({
      model: "fake/model",
      thinking: "high",
      tools: ["read", "bash"],
      approve: true,
    });
    expect(spawns).toEqual([
      {
        command: "pi",
        args: [
          "--mode",
          "rpc",
          "--no-session",
          "--model",
          "fake/model",
          "--thinking",
          "high",
          "--no-extensions",
          "--approve",
          "--tools",
          "read,bash",
        ],
        duplex: true,
      },
    ]);
  });

  it("sends each turn as a prompt command with its own id, and answers it from that turn's reply", async () => {
    const schema = { type: "object" } as never;
    const { session, stdin, say, accepted, settled, events } = await launchPi({
      schema,
    });
    const first = session.send("build it");
    expect(stdin.commands).toEqual([
      { id: "turn-1", type: "prompt", message: "build it" },
    ]);
    say(accepted("turn-1"), ...piReply('{"a":1}'), settled);
    await expect(first).resolves.toEqual({
      ok: true,
      output: '{"a":1}',
      exitCode: null,
      structured: { value: { a: 1 } },
    });

    const second = session.send("fix F1");
    expect(stdin.commands[1]).toEqual({
      id: "turn-2",
      type: "prompt",
      message: "fix F1",
    });
    // A turn that says nothing is not answered by the turn before it.
    say(accepted("turn-2"), ...piReply(""), settled);
    await expect(second).resolves.toMatchObject({ ok: true, output: "" });
    // One session, initialized once; no price reaches a normalized event.
    expect(events.filter((e) => e.type === "session.init")).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain("cost");
    // Its stdin stays open between turns: EOF would end pi.
    expect(stdin.ended).toBe(false);
  });

  it("fails the turn a response refuses, and leaves the session to its caller", async () => {
    const { session, say } = await launchPi();
    const turn = session.send("go");
    say({
      id: "turn-1",
      type: "response",
      command: "prompt",
      success: false,
      error: "Model not found: invalid/model",
    });
    await expect(turn).resolves.toEqual({
      ok: true,
      output: "",
      exitCode: null,
      error: "pi refused the prompt: Model not found: invalid/model",
    });
  });

  it("ignores a response that is not the running prompt's", async () => {
    const { session, say, accepted, settled } = await launchPi();
    const turn = session.send("go");
    let done = false;
    void turn.then(() => {
      done = true;
    });
    say(
      { type: "response", command: "parse", success: false, error: "bad" },
      { id: "turn-0", type: "response", command: "prompt", success: false },
    );
    await tick();
    expect(done).toBe(false);
    say(accepted("turn-1"), ...piReply("ok"), settled);
    await expect(turn).resolves.toMatchObject({ output: "ok" });
  });

  it("settles on agent_settled, not agent_end: a retry and a compaction's recovery follow agent_end", async () => {
    const { session, say, accepted, settled, events } = await launchPi();
    const turn = session.send("go");
    let done = false;
    void turn.then(() => {
      done = true;
    });
    say(
      accepted("turn-1"),
      ...piReply("", { stopReason: "error", errorMessage: "overflow" }),
      { type: "agent_end", messages: [], willRetry: true },
    );
    await tick();
    expect(done).toBe(false);
    say(...piCompaction("overflow"), ...piReply("recovered"), {
      type: "agent_end",
      messages: [],
      willRetry: false,
    });
    await tick();
    expect(done).toBe(false);
    say(settled);
    // The retry that succeeded supersedes the failure before it.
    await expect(turn).resolves.toEqual({
      ok: true,
      output: "recovered",
      exitCode: null,
    });
    // The compaction is reported as a notice, in both modes alike.
    expect(
      events.filter((e) => e.type === "notice" && e.compaction !== undefined),
    ).toEqual([
      expect.objectContaining({
        lines: ["context compaction started (overflow)"],
      }),
      expect.objectContaining({
        lines: ["context compacted (overflow): 90000 → 12000 tokens"],
        compaction: {
          trigger: "overflow",
          tokensBefore: 90000,
          tokensAfter: 12000,
        },
      }),
    ]);
  });

  it("calls a crash no outage, whatever the last reply before it had met", async () => {
    const { pending } = await runPi(
      `${reply("", { stopReason: "error", errorMessage: "overloaded" })}\n`,
      { code: 1 },
    );
    const outcome = await pending;
    expect(outcome).toMatchObject({
      ...{ ok: false, exitCode: 1, error: "overloaded" },
    });
    expect(outcome).not.toHaveProperty("outage");
  });

  it("reports a failure that arrives in the event stream after the prompt was accepted", async () => {
    const { session, say, accepted, settled } = await launchPi({
      schema: { type: "object" } as never,
    });
    const turn = session.send("go");
    say(
      accepted("turn-1"),
      ...piReply("{}", { stopReason: "error", errorMessage: "overloaded" }),
      settled,
    );
    // No answer is parsed from a failed reply.
    await expect(turn).resolves.toEqual({
      ok: true,
      output: "{}",
      exitCode: null,
      error: "overloaded",
      outage: "certain",
    });
  });

  it("splits stdout on LF only: a record holding U+2028, U+2029 or a split multibyte character stays whole", async () => {
    const { session, out, accepted, settled } = await launchPi();
    const turn = session.send("go");
    const text = "line\u2028separator\u2029paragraph é";
    const bytes = Buffer.from(
      [accepted("turn-1"), ...piReply(text), settled]
        .map((r) => `${JSON.stringify(r)}\r\n`)
        .join(""),
    );
    // The separators are on the wire raw, where a line reader would split,
    // and the chunks cut the two-byte character in half.
    expect(bytes.includes(Buffer.from("\u2028"))).toBe(true);
    expect(bytes.includes(Buffer.from("\u2029"))).toBe(true);
    const cut = bytes.indexOf(Buffer.from("é")) + 1;
    out.emit("data", bytes.subarray(0, cut));
    out.emit("data", bytes.subarray(cut));
    await expect(turn).resolves.toMatchObject({ ok: true, output: text });
  });

  it("asks pi to abort the running turn when the owner cancels", async () => {
    const { session, stdin, say, abort, accepted } = await launchPi();
    const turn = session.send("go");
    say(accepted("turn-1"));
    abort.abort();
    expect(stdin.commands.at(-1)).toEqual({ type: "abort" });
    say(
      ...piReply("", { stopReason: "aborted" }),
      { type: "agent_end", messages: [], willRetry: false },
      { type: "agent_settled", aborted: true },
      { type: "response", command: "abort", success: true },
    );
    await expect(turn).resolves.toMatchObject({
      ok: true,
      error: "Request aborted",
    });
  });

  it("closes by ending stdin, which is pi's orderly shutdown, and waits for the exit", async () => {
    const { session, stdin, say, exit, accepted, settled } = await launchPi();
    const turn = session.send("go");
    say(accepted("turn-1"), ...piReply("done"), settled);
    await turn;
    let closed = false;
    const closing = session.close().then(() => {
      closed = true;
    });
    expect(stdin.ended).toBe(true);
    // No command follows the EOF, and nothing is written to say goodbye.
    expect(stdin.commands).toHaveLength(1);
    await tick();
    expect(closed).toBe(false);
    exit({ code: 0 });
    await closing;
    expect(closed).toBe(true);
    // A turn sent to a session that is gone is answered, not left hanging.
    await expect(session.send("more")).resolves.toEqual({
      ok: false,
      output: "",
      exitCode: 0,
    });
  });

  it("answers the running turn when pi exits under it", async () => {
    const { session, say, exit, accepted } = await launchPi();
    const turn = session.send("go");
    say(accepted("turn-1"), ...piReply("half"));
    exit({ code: 1 });
    await expect(turn).resolves.toEqual({
      ok: false,
      output: "half",
      exitCode: 1,
    });
  });

  it("names the binary when the gate could not find it", async () => {
    const { session, exit } = await launchPi();
    const turn = session.send("go");
    exit({ code: 127 });
    await expect(turn).resolves.toEqual({
      ok: false,
      output: "",
      exitCode: 127,
      error: 'failed to spawn "pi": command not found (exit 127)',
    });
  });

  it("removes its prompt file when the session ends, however the test that launched it went", async () => {
    const { session, spawns, exit } = await launchPi({
      systemPrompt: "be helpful",
    });
    const file =
      spawns[0].args[spawns[0].args.indexOf("--append-system-prompt") + 1];
    expect(fs.existsSync(file)).toBe(true);
    exit({ code: 0 });
    await expect(session.exited).resolves.toEqual({ exitCode: 0 });
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });

  it("reports an exit between two turns, which nothing else would notice", async () => {
    const { session, say, exit, accepted, settled } = await launchPi();
    const turn = session.send("go");
    say(accepted("turn-1"), ...piReply("done"), settled);
    await turn;
    let gone = false;
    void session.exited.then(() => {
      gone = true;
    });
    await tick();
    expect(gone).toBe(false);
    exit({ code: 1 });
    await expect(session.exited).resolves.toEqual({ exitCode: 1 });
  });

  it("still answers the turn pi exits under when its prompt file cannot be removed", async () => {
    const { session, spawns, say, exit, accepted } = await launchPi({
      systemPrompt: "be helpful",
    });
    const file =
      spawns[0].args[spawns[0].args.indexOf("--append-system-prompt") + 1];
    directories.push(path.dirname(file));
    const turn = session.send("go");
    say(accepted("turn-1"), ...piReply("half"));
    removal.error = new Error("EACCES: permission denied");
    exit({ code: 1 });
    // The turn settles, and says what could not be cleaned up.
    const error =
      "pi's prompt file could not be removed: EACCES: permission denied";
    await expect(turn).resolves.toEqual({
      ok: false,
      output: "half",
      exitCode: 1,
      error,
    });
    // The exit is reported, never thrown, and closing still resolves.
    await expect(session.exited).resolves.toEqual({ exitCode: 1, error });
    await expect(session.close()).resolves.toBeUndefined();
  });

  it("refuses a turn while another runs", async () => {
    const { session } = await launchPi();
    void session.send("go");
    await expect(session.send("again")).rejects.toThrow(
      "a turn is already running",
    );
  });
});
