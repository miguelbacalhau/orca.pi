import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  HostedProcess,
  HostSpawnOptions,
  ProcessExit,
} from "../../../../src/core/subagents/harness/host.ts";
import { piAdapter } from "../../../../src/core/subagents/harness/pi.ts";
import {
  DEFAULT_HARNESS,
  harnessAdapter,
  harnesses,
  isHarness,
} from "../../../../src/core/subagents/harness/registry.ts";
import type {
  HarnessEvent,
  HarnessRequest,
} from "../../../../src/core/subagents/harness/types.ts";

const directories: string[] = [];
afterEach(() => {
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

/** Runs the adapter against a scripted child: its stdout, then its exit. */
async function runPi(
  stdout: string,
  exit: ProcessExit,
  overrides: Partial<HarnessRequest> = {},
) {
  const spawns: HostSpawnOptions[] = [];
  const events: HarnessEvent[] = [];
  const out = new EventEmitter();
  let close: (exit: ProcessExit) => void = () => {};
  const child: HostedProcess = {
    pid: 1,
    stdin: null,
    stdout: out,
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
  return { pending, spawns, events };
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
    expect(harnesses).toEqual(["pi"]);
    expect(DEFAULT_HARNESS).toBe("pi");
    expect(harnessAdapter("pi")).toBe(piAdapter);
    expect(isHarness("pi")).toBe(true);
    expect(isHarness("claude")).toBe(false);
    expect(isHarness("toString")).toBe(false);
  });
});

describe("the pi adapter", () => {
  it("launches a one-shot json child without a protocol pipe", async () => {
    const { pending, spawns, events } = await runPi(`${reply("hi")}\n`, {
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
        args: [
          "--mode",
          "json",
          "-p",
          "--no-session",
          "--no-extensions",
          "do it",
        ],
      },
    ]);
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
