import { type ChildProcess, spawn } from "node:child_process";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import {
  type QuestionEvent,
  QuestionReader,
} from "../../src/core/questions/api.ts";

export type Json = Record<string, unknown>;
export type Asked = Extract<QuestionEvent, { type: "asked" }>;

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(
  path.dirname(
    fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")),
  ),
  "cli.js",
);

/** A real `pi --mode rpc` child running `child.ts` in `cwd`, and its client. */
export function startChild(
  cwd: string,
  agentDir = path.join(path.dirname(cwd), "agent"),
) {
  const root = path.dirname(cwd);
  const child: ChildProcess = spawn(
    process.execPath,
    [
      cli,
      "--mode",
      "rpc",
      "--approve",
      "--offline",
      "--no-extensions",
      "-e",
      path.join(here, "child.ts"),
      "--model",
      "faux/scripted",
      "--session-dir",
      path.join(root, "sessions"),
    ],
    {
      cwd,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  /** Every record the child wrote, in order. */
  const records: Json[] = [];
  /** What a reader made of them, in order. */
  const events: QuestionEvent[] = [];
  const reader = new QuestionReader();
  let stderr = "";
  child.stderr?.on("data", (data) => {
    stderr += data;
  });
  if (!child.stdout) throw new Error("no stdout");
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const record = JSON.parse(line) as Json;
    records.push(record);
    const event = reader.read(record);
    if (event) events.push(event);
  });
  const exited = new Promise<number | null>((resolve) =>
    // `close`, not `exit`: everything it wrote has been read by then.
    child.once("close", resolve),
  );
  const send = (record: Json) =>
    child.stdin?.write(`${JSON.stringify(record)}\n`);
  const until = <T>(read: () => T | undefined): Promise<T> =>
    vi.waitFor(
      () => {
        const found = read();
        if (found === undefined)
          throw new Error(
            `Nothing yet. ${stderr}\n${records
              .slice(-5)
              .map((r) => JSON.stringify(r).slice(0, 300))
              .join("\n")}`,
          );
        return found;
      },
      { timeout: 30000, interval: 10 },
    );
  let ids = 0;
  /** Sends a command; resolves to its response, which must be a success. */
  const request = async (command: Json): Promise<Json> => {
    const id = `c${++ids}`;
    send({ id, ...command });
    const response = await until(() =>
      records.find((r) => r.type === "response" && r.id === id),
    );
    if (response.success !== true) throw new Error(String(response.error));
    return (response.data ?? {}) as Json;
  };
  const prompt = (message: string) => request({ type: "prompt", message });
  const count = (type: string) => records.filter((r) => r.type === type).length;
  return {
    records,
    events,
    send,
    until,
    request,
    prompt,
    exited,
    /** The questions asked so far. */
    asked: () => events.filter((e): e is Asked => e.type === "asked"),
    /** The withdrawals told so far. */
    withdrawn: () => events.filter((e) => e.type === "withdrawn"),
    /** Waits until `n` questions have been asked, and returns them all. */
    questions: (n: number) =>
      until(() => {
        const all = events.filter((e): e is Asked => e.type === "asked");
        return all.length >= n ? all : undefined;
      }),
    answer: (id: string, answer: Json) =>
      send({ type: "extension_ui_response", id, ...answer }),
    /** One turn in which the model calls `calls`; resolves when it is over. */
    turn: async (...calls: [string, Json][]) => {
      const settled = count("agent_settled");
      await prompt(JSON.stringify(calls));
      await until(() => (count("agent_settled") > settled ? true : undefined));
    },
    entries: async () =>
      (await request({ type: "get_entries" })).entries as Json[],
    /** What `ctx.ui.notify` said. */
    said: () =>
      records
        .filter((r) => r.method === "notify")
        .map((r) => String(r.message)),
    /** The errors handlers and commands threw. */
    errors: () => records.filter((r) => r.type === "extension_error"),
    /** Ends the session as a client does, by closing its input. */
    stop: () => {
      child.stdin?.end();
      return exited;
    },
    kill: () => child.kill("SIGKILL"),
  };
}
export type Child = ReturnType<typeof startChild>;
