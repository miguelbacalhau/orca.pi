/**
 * The pi adapter, whose children all run behind the duplex gate: a prompt
 * goes over stdin, never in argv, which the system bounds (1 MB with the
 * environment on macOS, 128 KB an argument on Linux). A one-shot request is
 * one `pi --mode json -p --no-session` child whose whole stdin is the prompt.
 * A session is one `pi --mode rpc --no-session` child: each turn is a
 * `prompt` command written to its stdin, and it ends when that stdin does.
 * Both build the same argv, restrict tools and extensions alike, parse the
 * same JSONL event stream into normalized events (`pi-events.ts`), and read
 * the answer off the final reply.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { TSchema } from "typebox";
import { parseStrictJson, renderSchemaInstruction } from "../structured.ts";
import { projectSkillPaths } from "./claude-project.ts";
import { bare, exactModel, ranAnother, sameModel } from "./exact.ts";
import { createJsonlReader } from "./jsonl.ts";
import { piOutage } from "./outage.ts";
import { findOnPath } from "./path.ts";
import { createPiNormalizer } from "./pi-events.ts";
import { SHELLS_VARIABLE } from "./pi-shells.ts";
import type {
  Availability,
  HarnessAdapter,
  HarnessExit,
  HarnessLaunch,
  HarnessOutcome,
  HarnessRequest,
  HarnessSession,
} from "./types.ts";

/** The child command, resolved through PATH (which `bun run` extends). */
export const PI_BINARY = "pi";

/** The extension by which a child writes down the shells it starts. */
const SHELLS = fileURLToPath(new URL("./pi-shells.ts", import.meta.url));
/** What tells it where, beside this process's environment. */
const shellsEnv = ({ shells }: Pick<HarnessLaunch, "shells">) =>
  shells === undefined
    ? {}
    : { env: { ...process.env, [SHELLS_VARIABLE]: shells } };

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

/**
 * Child argv, in a fixed order so it is deterministic to assert against. A
 * request with a prompt is a one-shot run, which reads it from stdin; one
 * without is a session, which reads its prompts there as RPC commands.
 */
export function piArgs(
  request: HarnessRequest | HarnessLaunch,
  promptFile: string | undefined,
): string[] {
  const args =
    "prompt" in request
      ? ["--mode", "json", "-p", "--no-session"]
      : ["--mode", "rpc", "--no-session"];
  // With its provider, the name is looked up among that provider's models
  // alone, and whole: there pi takes its own id first, also where the
  // provider has another whose id is the whole name (`openrouter/auto`
  // beside `auto`). Alone, `provider/id` is only a hint to pi, which may take
  // the text for an id that another provider has.
  const { provider, model } = request;
  if (model !== undefined) {
    if (provider !== undefined && model.startsWith(`${provider}/`))
      args.push("--provider", provider);
    args.push("--model", model);
  }
  if (request.thinking !== undefined) args.push("--thinking", request.thinking);
  if (promptFile !== undefined) args.push("--append-system-prompt", promptFile);
  // Every child, isolated or not: a discovered extension is a second copy of
  // this one (the repository's `.pi/extensions` leads back to it), whose
  // `session_start` would open a main recording for a session that is a
  // child's. Only the built-in that supplies the child's model comes back.
  args.push("--no-extensions");
  const builtin = builtinProviders[request.model?.split("/")[0] ?? ""];
  if (builtin !== undefined) args.push("-e", builtin);
  if (request.extension !== undefined) args.push("-e", request.extension);
  if (request.shells !== undefined) args.push("-e", SHELLS);
  if (request.approve) args.push("--approve");
  // Pi installs a package the project's settings name and that is missing,
  // whatever else is turned off: one that only reads changes nothing, so it
  // starts offline, which only keeps pi from what it does as it starts (that
  // install, its tools' download, a look for a newer catalog or version). Nor
  // does it get a skill, which pi finds in a trusted project by itself.
  if (bare(request)) args.push("--offline", "--no-skills");
  if (request.tools !== undefined)
    args.push(
      ...(request.tools.length
        ? ["--tools", request.tools.join(",")]
        : ["--no-tools"]),
    );
  // Without discovered extensions no child has the one that shows pi the
  // repository's `.claude/skills`, so each is named, by its file. Never the user's own:
  // an answer must not depend on whose machine it came from. Only as pi
  // offers a project's skills itself: in a worktree that is trusted, and to
  // an agent with a tool to open one, since pi lists none without. Pi's own
  // discovery comes first, so a skill it found keeps its name.
  const opens =
    request.tools === undefined ||
    request.tools.some((tool) => tool === "read" || tool === "bash");
  if (request.approve && opens)
    for (const skill of projectSkillPaths(request.cwd))
      args.push("--skill", skill);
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
  failure(): ReplyFailure | undefined;
  /** Whether the last assistant message ended at the most its model may write. */
  cut(): boolean;
}

/** A failed reply, as a `HarnessOutcome` says it. */
type ReplyFailure = Required<Pick<HarnessOutcome, "error">> &
  Pick<HarnessOutcome, "outage">;

export function createPiReply(): PiReply {
  let text = "";
  let failure: ReplyFailure | undefined;
  let cut = false;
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
      failure = undefined;
      cut = stopReason === "length";
      if (stopReason === "error" || stopReason === "aborted") {
        const error =
          typeof errorMessage === "string" && errorMessage !== ""
            ? errorMessage
            : `Request ${stopReason}`;
        const outage = stopReason === "error" ? piOutage(error) : undefined;
        failure = { error, ...(outage === undefined ? {} : { outage }) };
      }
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
    failure: () => failure,
    cut: () => cut,
  };
}

/**
 * What an exact launch is held to, or undefined for any other. Throws
 * where it cannot be pinned: without its provider, pi takes `provider/id`
 * for a hint and may give the run to another provider that has such an id.
 */
function pinned(
  request: HarnessLaunch,
): { provider: string; id: string } | undefined {
  if (request.exact !== true) return undefined;
  const model = exactModel(request, "pi");
  const { provider } = request;
  if (provider === undefined || !model.startsWith(`${provider}/`))
    throw new Error(
      `an exact launch on pi needs the provider of ${model}: without it pi may run that id on another provider`,
    );
  return { provider, id: model.slice(provider.length + 1) };
}

/**
 * Why an exact launch stops at `event`, one of pi's own: a reply of
 * another model than `pin`. Pi matches an id loosely within a provider, so
 * a child without the session's extensions may run another (`model`), and
 * a provider may answer with a fallback (`responseModel`, which pi sets
 * only when the provider named another id than the one asked for). A reply
 * that does not say its model is not known to be the one asked for. This
 * sees a fallback only where pi reports who answered, and some of its
 * provider clients do not (the OpenAI Responses ones, so an Azure deployment
 * that is pointed at another model): that is not caught.
 */
function another(
  pin: { provider: string; id: string },
  event: unknown,
): string | undefined {
  const message = isRecord(event) ? event.message : undefined;
  if (!isRecord(message) || message.role !== "assistant") return undefined;
  const { provider, model, responseModel } = message;
  const asked = `${pin.provider}/${pin.id}`;
  if (typeof provider !== "string" || typeof model !== "string")
    return ranAnother(asked, "a model that pi did not name");
  if (provider !== pin.provider || model !== pin.id)
    return ranAnother(asked, `${provider}/${model}`);
  return typeof responseModel === "string" && !sameModel(pin.id, responseModel)
    ? ranAnother(asked, `${provider}/${responseModel}`)
    : undefined;
}

/** A command pi could not be started for, as the gate's shell reports it. */
const notFound = `failed to spawn "${PI_BINARY}": command not found (exit 127)`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The turn a session is answering. */
interface Turn {
  id: string;
  reply: PiReply;
  settle(outcome: HarnessOutcome): void;
}

/**
 * One `pi --mode rpc` child. A turn is a `prompt` command with an id. A
 * `response` that refuses it fails the turn; once accepted, the turn's
 * failures arrive in the event stream, and it settles on `agent_settled`:
 * `agent_end` only closes one low-level run, and a retry or a compaction's
 * recovery may still follow it. Stdout is split on LF alone (`jsonl.ts`):
 * U+2028 and U+2029 are legal inside a JSON string, and a line reader that
 * splits on them would cut a record in two.
 */
async function launchPi(
  request: HarnessLaunch,
  context: Parameters<NonNullable<HarnessAdapter["launch"]>>[1],
): Promise<HarnessSession> {
  const pin = pinned(request);
  const promptFile = writePromptFile(
    composePromptText(request.systemPrompt, request.schema),
  );
  const cleanup = (): void => {
    if (promptFile) fs.rmSync(promptFile.dir, { recursive: true, force: true });
  };
  let child: ReturnType<typeof context.host.spawn>;
  try {
    child = context.host.spawn({
      command: PI_BINARY,
      args: piArgs(request, promptFile?.file),
      ...shellsEnv(request),
      duplex: true,
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  const stdin = child.stdin;
  const reader = createJsonlReader();
  const normalizer = createPiNormalizer(pin !== undefined);
  const decoder = new StringDecoder("utf8");
  let events = 0;
  let turns = 0;
  let turn: Turn | undefined;
  /** Set once the process is gone: how it went. */
  let exit: { code: number | null; error?: string } | undefined;
  let ended = false;
  /** Set once an exact session ran another model: no turn is answered after. */
  let wrong: string | undefined;

  function settle(outcome: HarnessOutcome): void {
    const current = turn;
    turn = undefined;
    current?.settle(outcome);
  }

  /** What the running turn's replies amount to, the harness still up. */
  function answered(current: Turn, aborted: boolean): HarnessOutcome {
    const output = current.reply.output();
    const failure =
      current.reply.failure() ??
      (aborted ? { error: "Request aborted" } : undefined);
    return {
      ok: true,
      output,
      exitCode: null,
      ...failure,
      ...(failure === undefined && request.schema !== undefined
        ? { structured: parseStrictJson(output) }
        : {}),
    };
  }

  function response(record: Record<string, unknown>): void {
    // Only the running turn's own prompt is waited on: an `abort` answers
    // too, and so does a line pi could not parse.
    if (turn === undefined || record.id !== turn.id) return;
    if (record.success === false) {
      settle({
        ok: true,
        output: "",
        exitCode: null,
        error: `pi refused the prompt: ${
          typeof record.error === "string" ? record.error : "no reason given"
        }`,
      });
      return;
    }
    // A prompt something handled starts no run, so nothing would settle it.
    const data = isRecord(record.data) ? record.data : {};
    if (data.disposition === "handled")
      settle({
        ok: true,
        output: "",
        exitCode: null,
        error: "pi handled the prompt without running it",
      });
  }

  function consume(parsed: unknown[]): void {
    for (const event of parsed) {
      events += 1;
      if (isRecord(event) && event.type === "response") {
        response(event);
        continue;
      }
      turn?.reply.event(event);
      for (const normalized of normalizer.event(event))
        context.emit(normalized);
      if (wrong !== undefined) continue;
      wrong = pin && another(pin, event);
      if (wrong !== undefined) {
        settle({ ok: false, output: "", exitCode: null, error: wrong });
        child.terminate();
        continue;
      }
      if (isRecord(event) && event.type === "agent_settled" && turn)
        settle(answered(turn, event.aborted === true));
    }
  }

  child.stdout?.on("data", (chunk: unknown) => {
    consume(
      reader.feed(
        Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk),
      ),
    );
  });

  /** What a turn amounts to when the process is gone before it settled. */
  function gone(reply?: PiReply): HarnessOutcome {
    const code = exit?.code ?? null;
    const error =
      exit?.error ??
      (code === 127 && events === 0 ? notFound : undefined) ??
      reply?.failure()?.error;
    return {
      ok: false,
      output: reply?.output() ?? "",
      exitCode: code,
      ...(error === undefined ? {} : { error }),
    };
  }

  // Whatever fails on the way out, the running turn is answered and the
  // exit is reported: a turn nobody settles would hang its owner for good.
  const exited = child.closed.then((result): HarnessExit => {
    let failure = result.error;
    const failed = (what: string, error: unknown): void => {
      failure ??= `${what}: ${error instanceof Error ? error.message : String(error)}`;
    };
    try {
      consume([...reader.feed(decoder.end()), ...reader.flush()]);
    } catch (error) {
      failed("pi's last output could not be read", error);
    }
    try {
      cleanup();
    } catch (error) {
      failed("pi's prompt file could not be removed", error);
    }
    exit = {
      code: result.code,
      ...(failure === undefined ? {} : { error: failure }),
    };
    if (turn) settle(gone(turn.reply));
    return {
      exitCode: result.code,
      ...(failure === undefined ? {} : { error: failure }),
    };
  });

  function write(command: object): boolean {
    if (stdin === null || ended || exit !== undefined) return false;
    stdin.write(`${JSON.stringify(command)}\n`);
    return true;
  }

  // Graceful first: pi stops the run and settles it. The runner terminates
  // the group whatever comes of this.
  context.signal.addEventListener("abort", () => write({ type: "abort" }), {
    once: true,
  });

  return {
    send(prompt) {
      if (turn !== undefined)
        return Promise.reject(new Error("a turn is already running"));
      if (wrong !== undefined)
        return Promise.resolve({
          ok: false,
          output: "",
          exitCode: null,
          error: wrong,
        });
      if (exit !== undefined) return Promise.resolve(gone());
      if (stdin === null || ended)
        return Promise.resolve({
          ok: false,
          output: "",
          exitCode: null,
          error: "the pi session's stdin is closed",
        });
      turns += 1;
      const id = `turn-${turns}`;
      return new Promise<HarnessOutcome>((resolve) => {
        // A reply per turn: an earlier turn's text never answers this one.
        turn = { id, reply: createPiReply(), settle: resolve };
        write({ id, type: "prompt", message: prompt });
      });
    },
    close() {
      // EOF on stdin is pi's orderly shutdown.
      if (!ended) {
        ended = true;
        stdin?.end();
      }
      return exited.then(() => {});
    },
    exited,
  };
}

export const piAdapter: HarnessAdapter = {
  // Pi's models are the session's registry's, so none are listed here.
  thinking: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],

  async available(env): Promise<Availability> {
    return findOnPath(PI_BINARY, env) !== undefined
      ? { ok: true }
      : { ok: false, reason: `"${PI_BINARY}" is not on PATH` };
  },

  async run(request, context) {
    const pin = pinned(request);
    const promptFile = writePromptFile(
      composePromptText(request.systemPrompt, request.schema),
    );
    try {
      const child = context.host.spawn({
        command: PI_BINARY,
        args: piArgs(request, promptFile?.file),
        ...shellsEnv(request),
        duplex: true,
      });
      // With no message in argv, pi's first prompt is its stdin up to EOF,
      // trimmed. Only argv reads a leading `-` or `@` as an option or a file;
      // a leading `/` names a skill or a template either way. A child that
      // never started has no stdin, and `closed` says why.
      child.stdin?.write(request.prompt);
      child.stdin?.end();
      const reader = createJsonlReader();
      const reply = createPiReply();
      const normalizer = createPiNormalizer(pin !== undefined);
      // A multibyte character split across two chunks is held back until
      // its last byte arrives instead of becoming U+FFFD.
      const decoder = new StringDecoder("utf8");
      let events = 0;
      let wrong: string | undefined;
      const consume = (parsed: unknown[]): void => {
        for (const event of parsed) {
          events += 1;
          reply.event(event);
          for (const normalized of normalizer.event(event))
            context.emit(normalized);
          if (wrong !== undefined) continue;
          wrong = pin && another(pin, event);
          if (wrong !== undefined) child.terminate();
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
      // Whatever it went on to say is another model's: none of it is an answer.
      if (wrong !== undefined)
        return { ok: false, output: "", exitCode: exit.code, error: wrong };
      if (exit.error !== undefined) throw new Error(exit.error);
      // The gate's shell reports a command it could not find as 127.
      if (exit.code === 127 && events === 0) throw new Error(notFound);
      const ok = exit.code === 0;
      const failure = reply.failure();
      const output = reply.output();
      return {
        ok,
        output,
        exitCode: exit.code,
        // One that died failed by itself, whatever its last reply had met.
        ...(ok || failure === undefined ? failure : { error: failure.error }),
        ...(reply.cut() ? { cut: true as const } : {}),
        ...(ok && failure === undefined && request.schema !== undefined
          ? { structured: parseStrictJson(output) }
          : {}),
      };
    } finally {
      if (promptFile)
        fs.rmSync(promptFile.dir, { recursive: true, force: true });
    }
  },

  launch: launchPi,
};
