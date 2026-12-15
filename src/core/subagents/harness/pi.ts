/**
 * The pi adapter: one `pi --mode json -p --no-session` child per request,
 * with stdin closed. It builds the argv, restricts tools and extensions,
 * parses the JSONL event stream into normalized events (`pi-events.ts`), and
 * reads the answer off the final reply.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { TSchema } from "typebox";
import { parseStrictJson, renderSchemaInstruction } from "../structured.ts";
import { createJsonlReader } from "./jsonl.ts";
import { createPiNormalizer } from "./pi-events.ts";
import type { Availability, HarnessAdapter, HarnessRequest } from "./types.ts";

/** The child command, resolved through PATH (which `bun run` extends). */
export const PI_BINARY = "pi";

/**
 * Providers that pi's own built-in extensions register, by provider id.
 * `--no-extensions` turns those off too, so a child pinned to one of their
 * models loads just that extension back.
 */
const builtinProviders: Readonly<Record<string, string>> = {
  "llama.cpp": "builtin:llama.cpp",
};

/**
 * The full text the child's `--append-system-prompt` file carries: the
 * definition's system prompt, followed by the schema instruction when the
 * request has a schema. A blank system prompt leaves the instruction standing
 * alone, so a schema always reaches the child even without a prompt of its own.
 */
function composePromptText(
  systemPrompt: string,
  schema: TSchema | undefined,
): string {
  if (schema === undefined) return systemPrompt;
  const instruction = renderSchemaInstruction(schema);
  if (systemPrompt.trim() === "") return instruction;
  return `${systemPrompt}\n\n${instruction}`;
}

/** Writes the system prompt where `--append-system-prompt` can read it. */
function writePromptFile(
  systemPrompt: string,
): { dir: string; file: string } | undefined {
  if (systemPrompt.trim() === "") return undefined;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
  const file = path.join(dir, "prompt.md");
  fs.writeFileSync(file, systemPrompt, { encoding: "utf8", mode: 0o600 });
  return { dir, file };
}

/** Child argv, in a fixed order so it is deterministic to assert against. */
export function piArgs(
  request: HarnessRequest,
  promptFile: string | undefined,
): string[] {
  const args = ["--mode", "json", "-p", "--no-session"];
  if (request.model !== undefined) args.push("--model", request.model);
  if (request.thinking !== undefined) args.push("--thinking", request.thinking);
  if (promptFile !== undefined) args.push("--append-system-prompt", promptFile);
  // Every child, isolated or not: a discovered extension is a second copy of
  // this one (the repository's `.pi/extensions` leads back to it), whose
  // `session_start` would open a main recording for a session that is a
  // child's. Only the built-in that supplies the child's model comes back.
  args.push("--no-extensions");
  const builtin = builtinProviders[request.model?.split("/")[0] ?? ""];
  if (builtin !== undefined) args.push("-e", builtin);
  if (request.approve) args.push("--approve");
  if (request.tools !== undefined)
    args.push(
      ...(request.tools.length
        ? ["--tools", request.tools.join(",")]
        : ["--no-tools"]),
    );
  args.push(request.prompt);
  return args;
}

/** What the stream's assistant replies amount to once it ends. */
export interface PiReply {
  /** Feed one parsed stream event. */
  event(event: unknown): void;
  /** The last assistant message's text seen so far, or `""` if none yet. */
  output(): string;
  /**
   * Why the last assistant message failed, when it ended in `error` or
   * `aborted`. A later assistant message (a retry that succeeded) supersedes
   * an earlier failure, so only the final reply decides.
   */
  error(): string | undefined;
}

export function createPiReply(): PiReply {
  let text = "";
  let failure: string | undefined;
  return {
    event(event) {
      if (typeof event !== "object" || event === null) return;
      const { type, message } = event as { type?: unknown; message?: unknown };
      if (type !== "message_end") return;
      if (typeof message !== "object" || message === null) return;
      const { role, content, stopReason, errorMessage } = message as {
        role?: unknown;
        content?: unknown;
        stopReason?: unknown;
        errorMessage?: unknown;
      };
      if (role !== "assistant") return;
      // Pi's JSON mode exits 0 even when the final reply is a provider
      // error, so the reply's own stop reason is the only record of it.
      failure =
        stopReason === "error" || stopReason === "aborted"
          ? typeof errorMessage === "string" && errorMessage !== ""
            ? errorMessage
            : `Request ${stopReason}`
          : undefined;
      const parts: string[] = [];
      let calls = false;
      for (const block of Array.isArray(content) ? content : []) {
        if (typeof block !== "object" || block === null) continue;
        const { type: kind, text: value } = block as {
          type?: unknown;
          text?: unknown;
        };
        if (kind === "text" && typeof value === "string") parts.push(value);
        else if (kind === "toolCall") calls = true;
      }
      if (parts.length > 0) text = parts.join("\n");
      // A turn that only calls tools is not the answer, and a failed reply
      // keeps the partial text before it for whoever reads the failure. Any
      // other reply without text is the final one and it said nothing: an
      // earlier turn's text must not stand in for it.
      else if (!calls && failure === undefined) text = "";
    },
    output: () => text,
    error: () => failure,
  };
}

/** Whether `name` is an executable file in one of `env.PATH`'s directories. */
function onPath(name: string, env: NodeJS.ProcessEnv): boolean {
  const names =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").map((ext) => name + ext)
      : [name];
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    for (const candidate of names) {
      try {
        const file = path.join(dir, candidate);
        fs.accessSync(file, fs.constants.X_OK);
        if (fs.statSync(file).isFile()) return true;
      } catch {}
    }
  }
  return false;
}

export const piAdapter: HarnessAdapter = {
  // Pi's models are the session's registry's, so none are listed here.
  thinking: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],

  async available(env): Promise<Availability> {
    return onPath(PI_BINARY, env)
      ? { ok: true }
      : { ok: false, reason: `"${PI_BINARY}" is not on PATH` };
  },

  async run(request, context) {
    const promptFile = writePromptFile(
      composePromptText(request.systemPrompt, request.schema),
    );
    try {
      // One-shot pi reads nothing: the plain gate gives it /dev/null.
      const child = context.host.spawn({
        command: PI_BINARY,
        args: piArgs(request, promptFile?.file),
      });
      const reader = createJsonlReader();
      const reply = createPiReply();
      const normalizer = createPiNormalizer();
      // A multibyte character split across two chunks is held back until
      // its last byte arrives instead of becoming U+FFFD.
      const decoder = new StringDecoder("utf8");
      let events = 0;
      const consume = (parsed: unknown[]): void => {
        for (const event of parsed) {
          events += 1;
          reply.event(event);
          for (const normalized of normalizer.event(event))
            context.emit(normalized);
        }
      };
      child.stdout?.on("data", (chunk: unknown) => {
        consume(
          reader.feed(
            Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk),
          ),
        );
      });
      const exit = await child.closed;
      consume([...reader.feed(decoder.end()), ...reader.flush()]);
      if (exit.error !== undefined) throw new Error(exit.error);
      // The gate's shell reports a command it could not find as 127.
      if (exit.code === 127 && events === 0)
        throw new Error(
          `failed to spawn "${PI_BINARY}": command not found (exit 127)`,
        );
      const ok = exit.code === 0;
      const error = reply.error();
      const output = reply.output();
      return {
        ok,
        output,
        exitCode: exit.code,
        ...(error === undefined ? {} : { error }),
        ...(ok && error === undefined && request.schema !== undefined
          ? { structured: parseStrictJson(output) }
          : {}),
      };
    } finally {
      if (promptFile)
        fs.rmSync(promptFile.dir, { recursive: true, force: true });
    }
  },
};
