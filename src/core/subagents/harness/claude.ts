/**
 * The Claude Code adapter. Every launch, one-shot or session, is one
 * streaming-input `query()` of the Agent SDK whose `claude` child runs
 * behind the duplex gate of the process host: a turn is one user message
 * fed to the query, and it settles on its `result` message. The SDK is an
 * optional peer, imported only here and only when a launch or an
 * availability check needs it.
 *
 * A stage gets the repository's Claude setup and, isolated, none of the
 * user's: project settings, project skills, the `.mcp.json` servers for a
 * stage with a shell or a tool that edits, and the project instructions, which this adapter
 * supplies itself so that a workspace the user never trusted in Claude Code
 * reads the same as a trusted one (`claude-project.ts`). Authentication is
 * Claude Code's own: the environment passes through untouched and no login
 * is ever inspected.
 */
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ownChild, shellWord } from "../../execution/api.ts";
import { plainText } from "../../layout/api.ts";
import type { TokenUsage } from "../events.ts";
import { capText } from "../transcript.ts";
import type { ThinkingLevel } from "../types.ts";
import { createClaudeNormalizer, totalTokens } from "./claude-events.ts";
import {
  instructionExcludes,
  isSkillFile,
  projectSkills,
  readProjectInstructions,
  readProjectMcp,
  worktreeDirectories,
} from "./claude-project.ts";
import { bare, exactModel, ranAnother, sameModel } from "./exact.ts";
import {
  type HostedProcess,
  LaunchCancelled,
  type ProcessExit,
  type ProcessHost,
} from "./host.ts";
import { createClaudeOutage } from "./outage.ts";
import { findOnPath } from "./path.ts";
import type {
  Availability,
  HarnessAdapter,
  HarnessContext,
  HarnessExit,
  HarnessLaunch,
  HarnessOutcome,
  HarnessSession,
} from "./types.ts";

/** The executable, resolved through PATH. */
export const CLAUDE_BINARY = "claude";
export const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
/**
 * The SDK's own required peers. This package lists them as dependencies too,
 * since Pi installs a package without its dependencies' peers.
 */
export const SDK_PEERS = [
  "zod",
  "@anthropic-ai/sdk",
  "@modelcontextprotocol/sdk",
] as const;
/**
 * The oldest Claude Code this adapter can drive: `settingsDelivery:
 * "initialize"` needs 2.1.327 (and the default MCP delivery 2.1.326), and an
 * older executable exits at startup when handed either.
 */
export const CLAUDE_VERSION_FLOOR: readonly [number, number, number] = [
  2, 1, 327,
];

/**
 * A JSON Schema reaches the CLI as one argument (`--json-schema`), and
 * Linux caps a single argument at 128 KiB. The margin is the flag's own
 * name and the terminator.
 */
const SCHEMA_ARGUMENT_LIMIT = 128 * 1024 - 64;

/** How long Claude Code gets to exit, its input closed, before it is ended. */
const EXIT_GRACE_MS = 5000;

/** Pi's built-in tool names, and the Claude Code tool each one grants. */
const TOOLS: Readonly<Record<string, string>> = {
  read: "Read",
  grep: "Grep",
  find: "Glob",
  ls: "Glob",
  bash: "Bash",
  edit: "Edit",
  write: "Write",
};
/** The grants that make a stage one that may change things. */
const WRITING = new Set(["Bash", "Edit", "Write"]);
/** Of those, the ones that name the one file they change. */
const EDITING = new Set(["Edit", "Write"]);
/** What `web` adds. */
const WEB_TOOLS = ["WebSearch", "WebFetch"];
/** Listed beside a passed server that offers resources; they reach only it. */
const MCP_RESOURCE_TOOLS = new Set([
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
]);

/** As much of the SDK's `Query` as the adapter uses. */
export interface ClaudeQuery extends AsyncIterable<unknown> {
  interrupt(): Promise<unknown>;
  initializationResult(): Promise<unknown>;
}

/** What the SDK hands `spawnClaudeCodeProcess`. */
export interface ClaudeSpawnOptions {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
}

/** As much of the SDK's module as the adapter uses. */
export interface ClaudeSdk {
  query(params: {
    prompt: AsyncIterable<unknown>;
    options: Record<string, unknown>;
  }): ClaudeQuery;
}

/** What a test stands in for; each defaults to the real thing. */
export interface ClaudeDeps {
  /** Imports the Agent SDK. */
  loadSdk?: () => Promise<ClaudeSdk>;
  /**
   * What `<file> --version` prints, in place of running it: for the
   * preflight and for a launch alike.
   */
  version?: (file: string, env: NodeJS.ProcessEnv) => Promise<string>;
  /**
   * The SDK's entry file, from which its peers are looked up; undefined
   * when it cannot be located.
   */
  sdkLocation?: () => string | undefined;
  /** How long Claude Code gets to exit once its input closed. */
  exitGraceMs?: number;
  /**
   * The environment a launch reads: `PATH` for the executable and the
   * variables a `.mcp.json` names. The child's own environment is whatever
   * the SDK hands to the spawn, which is this process's.
   */
  env?: NodeJS.ProcessEnv;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const loadRealSdk = async (): Promise<ClaudeSdk> =>
  (await import("@anthropic-ai/claude-agent-sdk")) as unknown as ClaudeSdk;

/** `claude --version` per executable as it stood, so it is asked once. */
const versions = new Map<string, string>();

function versionKey(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${file}\0${stat.size}\0${stat.mtimeMs}`;
  } catch {
    return file;
  }
}

/** How long `claude --version` gets before it is ended. */
const PROBE_TIMEOUT_MS = 15_000;

/**
 * The preflight's probe, outside any launch: there is no host to start it
 * on, so it is bounded here, by a KILL the executable cannot ignore.
 */
function preflightVersion(
  file: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const key = versionKey(file);
  const known = versions.get(key);
  if (known !== undefined) return Promise.resolve(known);
  return new Promise<string>((resolve, reject) => {
    // Its timeout is this process's: one that exits meanwhile ends it itself.
    ownChild(
      execFile(
        file,
        ["--version"],
        { env, timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL" },
        (error, stdout) => {
          if (error) return reject(error);
          versions.set(key, String(stdout));
          resolve(String(stdout));
        },
      ),
    );
  });
}

/**
 * A launch's probe, on the launch's own host like every process of it: the
 * owner's cancellation ends it, and the launch drains it. A probe that will
 * not answer is terminated, TERM then KILL.
 */
async function launchVersion(
  file: string,
  host: ProcessHost,
  signal: AbortSignal,
): Promise<string> {
  const key = versionKey(file);
  const known = versions.get(key);
  if (known !== undefined) return known;
  const child = host.spawn({ command: file, args: ["--version"] });
  const decoder = new StringDecoder("utf8");
  let said = "";
  child.stdout?.on("data", (chunk: unknown) => {
    said += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.terminate();
  }, PROBE_TIMEOUT_MS);
  timer.unref?.();
  const cancel = (): void => child.terminate();
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  const exit = await child.closed;
  clearTimeout(timer);
  signal.removeEventListener("abort", cancel);
  if (signal.aborted) throw new LaunchCancelled();
  if (timedOut) throw new Error("it did not answer in time");
  if (exit.error !== undefined) throw new Error(exit.error);
  if (exit.code !== 0)
    throw new Error(
      exit.code === null
        ? "it exited abnormally"
        : `it exited with status ${exit.code}`,
    );
  said += decoder.end();
  versions.set(key, said);
  return said;
}

/** Where the installed SDK's entry file is, when that can be told. */
function realSdkLocation(): string | undefined {
  try {
    return createRequire(import.meta.url).resolve(SDK_PACKAGE);
  } catch {
    return undefined;
  }
}

/**
 * The SDK's required peers that are not installed where the SDK at `entry`
 * would find them: in a `node_modules` of its own directory or of one above
 * it. Importing the SDK does not show it: not every peer is loaded then.
 */
export function missingPeers(entry: string): string[] {
  let start = path.dirname(entry);
  try {
    start = path.dirname(fs.realpathSync(entry));
  } catch {}
  return SDK_PEERS.filter((peer) => {
    for (let dir = start; ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, "node_modules", peer, "package.json")))
        return false;
      if (path.dirname(dir) === dir) return true;
    }
  });
}

/** The first `x.y.z` in `text`. */
export function parseVersion(
  text: string,
): [number, number, number] | undefined {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return found
    ? [Number(found[1]), Number(found[2]), Number(found[3])]
    : undefined;
}

function below(
  version: readonly [number, number, number],
  floor: readonly [number, number, number],
): boolean {
  for (let i = 0; i < 3; i += 1) {
    const [have, need] = [version[i] ?? 0, floor[i] ?? 0];
    if (have !== need) return have < need;
  }
  return false;
}

/** The fix when the SDK or a peer of it is missing: it ships as a dependency. */
const REINSTALL = `reinstall orca.pi's dependencies (pi update it, or bun install in a clone)`;

/** Why the SDK did not import, and how to restore it. */
function sdkUnavailable(error: unknown): string {
  const message = errorText(error);
  const missing = /Cannot find (?:package|module) ['"]([^'"]+)['"]/.exec(
    message,
  )?.[1];
  const said =
    missing !== undefined
      ? `module ${missing} was not found`
      : (message.split("\n")[0] ?? message);
  return `the Claude Agent SDK could not be imported (${said}): ${REINSTALL}`;
}

/**
 * The Claude Code tools a stage's grants map to, without repeats. Throws
 * for a grant Claude Code has no tool for: a stage is never widened, nor
 * silently narrowed, to approximate one.
 */
export function claudeTools(grants: readonly string[]): string[] {
  const tools: string[] = [];
  for (const grant of grants) {
    const tool = TOOLS[grant];
    if (tool === undefined)
      throw new Error(
        `the claude harness has no tool for the grant "${grant}"`,
      );
    if (!tools.includes(tool)) tools.push(tool);
  }
  return tools;
}

/**
 * What a stage is offered beside its grants. Claude Code decides whether a
 * launch has them, and one without is no failure: Yield comes and goes
 * between launches of one version, and WebSearch depends on the provider.
 */
export function optionalTools(
  granted: readonly string[],
  web: boolean,
): string[] {
  return [
    // Waits for background work without ending the turn, which is the answer.
    "Yield",
    // Bash can start a command in the background; this ends one.
    ...(granted.includes("Bash") ? ["TaskStop"] : []),
    ...(web ? WEB_TOOLS : []),
  ];
}

/** What Claude Code names as the model of a reply that it wrote itself, as of a failure. */
const SYNTHETIC = "<synthetic>";

/**
 * Why an exact launch held to `asked` stops at `message`, an assistant
 * reply: another model wrote it, as after a fallback from one that is
 * overloaded or refused. Only the main conversation's replies count: a
 * subagent's has a parent, and a helper model's is no reply of the stream.
 * `asked` is an id, as the adapter offers its models: an alias (`opus`) is
 * no name a reply has, and fails.
 */
export function anotherModel(
  asked: string,
  message: Record<string, unknown>,
): string | undefined {
  const reported = replyModel(message);
  if (reported === undefined || reported === SYNTHETIC) return undefined;
  if (reported === null)
    return ranAnother(asked, "a model that Claude Code did not name");
  return sameModel(asked, reported) ? undefined : ranAnother(asked, reported);
}

/**
 * Who wrote `message`, an assistant reply of the main conversation: null
 * where it names nobody, `<synthetic>` for Claude Code's own words, and
 * undefined for a subagent's reply, which is none of that conversation.
 */
function replyModel(
  message: Record<string, unknown>,
): string | null | undefined {
  if (message.parent_tool_use_id != null) return undefined;
  const reply = isObject(message.message) ? message.message : {};
  return typeof reply.model === "string" ? reply.model : null;
}

/** The name Claude Code gives a server inside its tools' names. */
function serverKey(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** The SDK options for one level, or none where the harness's default stands. */
export function thinkingOptions(
  level: ThinkingLevel | undefined,
): Record<string, unknown> {
  switch (level) {
    case undefined:
      return {};
    case "off":
      return { thinking: { type: "disabled" } };
    case "minimal":
    case "low":
      return { effort: "low" };
    default:
      return { effort: level };
  }
}

/** What a launch expects Claude Code to report in `system/init`'s `tools`. */
interface ExpectedTools {
  /** The mapped grants: each must be there. */
  granted: readonly string[];
  /** Offered beside them: each may be there or not. */
  optional: readonly string[];
  skill: boolean;
  structured: boolean;
  /** The passed MCP servers, as their tools' names spell them. */
  servers: readonly string[];
}

/**
 * Why `tools`, as `system/init` lists them, is not the set the stage was
 * given, or undefined when it is. A tool nobody granted is refused, and so
 * is a granted one that is missing: a native build can omit Grep and Glob,
 * and a read stage has no Bash to fall back on.
 */
export function toolMismatch(
  tools: readonly string[],
  expected: ExpectedTools,
): string | undefined {
  const missing = expected.granted.filter((tool) => !tools.includes(tool));
  const extra = tools.filter(
    (tool) =>
      !expected.granted.includes(tool) &&
      !expected.optional.includes(tool) &&
      !(expected.skill && tool === "Skill") &&
      !(expected.structured && tool === "StructuredOutput") &&
      !(expected.servers.length > 0 && MCP_RESOURCE_TOOLS.has(tool)) &&
      !expected.servers.some((server) => tool.startsWith(`mcp__${server}__`)),
  );
  if (missing.length === 0 && extra.length === 0) return undefined;
  const parts = [
    ...(missing.length > 0 ? [`missing ${missing.join(", ")}`] : []),
    ...(extra.length > 0 ? [`not granted ${extra.join(", ")}`] : []),
  ];
  return `Claude Code's tools differ from the stage's grants: ${parts.join("; ")}`;
}

/** The prompts of a session, as the iterable the query reads its turns from. */
function createInput() {
  const pending: string[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  async function* messages(): AsyncGenerator<unknown, void> {
    for (;;) {
      for (let next = pending.shift(); next !== undefined; ) {
        yield {
          type: "user",
          message: { role: "user", content: next },
          parent_tool_use_id: null,
        };
        next = pending.shift();
      }
      // Ending the iterable closes Claude Code's stdin, and it exits.
      if (ended) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
  return {
    messages: messages(),
    push(prompt: string): void {
      pending.push(prompt);
      wake?.();
    },
    end(): void {
      ended = true;
      wake?.();
    },
  };
}

/**
 * A hosted process as the SDK's `SpawnedProcess`. The SDK only ever kills
 * to end the process, and the host ends a group one way: TERM, then KILL.
 * The forwarded `signal` fires once the SDK's own graceful close (stdin
 * EOF, then a grace) ran out, and ends the group the same way.
 */
function sdkProcess(hosted: HostedProcess, signal: AbortSignal) {
  const events = new EventEmitter();
  let exitCode: number | null = null;
  let exited = false;
  let killed = false;
  void hosted.closed.then((exit) => {
    exited = true;
    exitCode = exit.code;
    if (exit.error !== undefined && events.listenerCount("error") > 0)
      events.emit("error", new Error(exit.error));
    events.emit("exit", exit.code, null);
  });
  const end = (): boolean => {
    if (exited) return false;
    killed = true;
    hosted.terminate();
    return true;
  };
  if (signal.aborted) end();
  else signal.addEventListener("abort", end, { once: true });
  return {
    stdin: hosted.stdin,
    stdout: hosted.stdout,
    get killed() {
      return killed;
    },
    get exitCode() {
      return exitCode;
    },
    kill: (_signal?: NodeJS.Signals) => end(),
    on: (event: string, listener: (...args: unknown[]) => void) => {
      events.on(event, listener);
    },
    once: (event: string, listener: (...args: unknown[]) => void) => {
      events.once(event, listener);
    },
    off: (event: string, listener: (...args: unknown[]) => void) => {
      events.off(event, listener);
    },
  };
}

/**
 * What every Claude Code this extension starts goes through, a subagent's
 * and the main session's alike: the checks before it, and the one way its
 * process is spawned.
 */
function claudeRuntime(deps: ClaudeDeps) {
  const loadSdk = deps.loadSdk ?? loadRealSdk;
  const sdkLocation = deps.sdkLocation ?? realSdkLocation;
  const launchEnv = (): NodeJS.ProcessEnv => deps.env ?? process.env;

  /**
   * Whether the harness can be launched, and with which executable: the
   * absolute path that was checked is the one a launch then starts.
   * `probe` asks that executable its version.
   */
  async function check(
    env: NodeJS.ProcessEnv,
    probe: (file: string) => Promise<string>,
  ): Promise<{ ok: true; file: string } | { ok: false; reason: string }> {
    const file = findOnPath(CLAUDE_BINARY, env);
    if (file === undefined)
      return { ok: false, reason: `"${CLAUDE_BINARY}" is not on PATH` };
    const floor = CLAUDE_VERSION_FLOOR.join(".");
    let said: string;
    try {
      said = await probe(file);
    } catch (error) {
      if (error instanceof LaunchCancelled) throw error;
      return {
        ok: false,
        reason: `"${CLAUDE_BINARY} --version" failed: ${errorText(error)}`,
      };
    }
    const found = parseVersion(said);
    if (found === undefined)
      return {
        ok: false,
        reason: `"${CLAUDE_BINARY} --version" named no version (${said.trim().slice(0, 80)}); Claude Code ${floor} or newer is needed`,
      };
    if (below(found, CLAUDE_VERSION_FLOOR))
      return {
        ok: false,
        reason: `Claude Code ${found.join(".")} is older than ${floor}, the oldest this harness can drive`,
      };
    try {
      await loadSdk();
    } catch (error) {
      return { ok: false, reason: sdkUnavailable(error) };
    }
    // The import alone does not load every peer.
    const entry = sdkLocation();
    const missing = entry === undefined ? [] : missingPeers(entry);
    if (missing.length > 0)
      return {
        ok: false,
        reason: `the Claude Agent SDK's peer ${missing.join(", ")} is not installed: ${REINSTALL}`,
      };
    return { ok: true, file };
  }

  async function available(env: NodeJS.ProcessEnv): Promise<Availability> {
    const checked = await check(env, (file) =>
      deps.version ? deps.version(file, env) : preflightVersion(file, env),
    );
    return checked.ok ? { ok: true } : checked;
  }

  /**
   * The checked executable, absolute, and the SDK, for a launch on `host`.
   * Throws `LaunchCancelled` once `signal` aborts, and otherwise why Claude
   * Code cannot be launched.
   */
  async function prepare(
    host: ProcessHost,
    signal: AbortSignal,
  ): Promise<{ executable: string; sdk: ClaudeSdk }> {
    const env = launchEnv();
    const checked = await check(env, (file) =>
      deps.version
        ? deps.version(file, env)
        : launchVersion(file, host, signal),
    );
    if (signal.aborted) throw new LaunchCancelled();
    if (!checked.ok) throw new ClaudeUnavailable(checked.reason);
    // The very file that was checked: the child starts in another
    // directory, where a relative path could name another executable.
    const sdk = await loadSdk();
    // A kill during the import must leave nothing to start.
    if (signal.aborted) throw new LaunchCancelled();
    return { executable: checked.file, sdk };
  }

  return { available, prepare, launchEnv };
}

/** Why Claude Code cannot be launched at all. */
export class ClaudeUnavailable extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`the claude harness is unavailable: ${reason}`);
    this.name = "ClaudeUnavailable";
    this.reason = reason;
  }
}

/** `prepare` of the real runtime, or of what a test stands in for. */
export function prepareClaude(
  host: ProcessHost,
  signal: AbortSignal,
  deps: ClaudeDeps = {},
): Promise<{ executable: string; sdk: ClaudeSdk }> {
  return claudeRuntime(deps).prepare(host, signal);
}

/** The words of an assistant `message` of the agent's own, none of a helper's of Claude Code's. */
function textOf(message: Record<string, unknown>): string {
  const content = isObject(message.message) ? message.message.content : [];
  if (message.parent_tool_use_id || !Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      isObject(part) && part.type === "text" && typeof part.text === "string"
        ? [part.text]
        : [],
    )
    .join("\n");
}

/** Starts the `claude` the SDK asks for on `host`, as its `SpawnedProcess`. */
export function spawnClaude(
  host: ProcessHost,
  spawn: ClaudeSpawnOptions,
  more: NodeJS.ProcessEnv = {},
) {
  // The host refuses a cwd that is not the target worktree; one the SDK
  // left out could be anything.
  if (spawn.cwd === undefined)
    throw new Error("the Agent SDK named no cwd for Claude Code");
  const hosted = host.spawn({
    command: spawn.command,
    args: spawn.args,
    cwd: spawn.cwd,
    // The SDK's: this process's environment, credentials included.
    env: { ...spawn.env, ...more } as NodeJS.ProcessEnv,
    duplex: true,
  });
  if (hosted.stdin === null)
    throw new Error("the process host gave Claude Code no stdin");
  return { hosted, process: sdkProcess(hosted, spawn.signal) };
}

/**
 * What has Claude Code run `CLAUDE_ENV_FILE` in the shell of every command
 * before it, which so writes itself down in `shells`; the user's own such file
 * runs first.
 */
function notedShells(
  shells: string | undefined,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (shells === undefined) return {};
  const file = `${shells}.sh`;
  const theirs = env.CLAUDE_ENV_FILE;
  fs.writeFileSync(
    file,
    `${theirs ? `[ -r ${shellWord(theirs)} ] && . ${shellWord(theirs)}\n` : ""}echo "$$ $(date +%s)" >> ${shellWord(shells)}\n`,
  );
  return { CLAUDE_ENV_FILE: file };
}

/** As much as is read here of what Claude Code says about a call it asks for. */
interface PermissionAsk {
  /** An `ask` rule of the settings is behind it: it wants a person's yes. */
  matchedAskRule?: unknown;
  /** Why it asks, as the SDK passes it on beside its declared fields. */
  decisionReasonType?: unknown;
  /** The same in words, which may hold anything a command or a hook says. */
  decisionReason?: unknown;
  /** No answer but a person's own will do. */
  requiresUserInteraction?: unknown;
}

/**
 * The kinds of reason (`decision_reason_type` in the SDK's types) for which a
 * shell command is asked about by nothing but Claude Code's own mode: the
 * stage was given the shell, so it runs. Not among them: a rule or a hook of
 * the project's (`rule`, `hook`), Claude Code's check of what a command may
 * destroy or change of its own files (`safetyCheck`), one that wants out of a
 * sandbox (`sandboxOverride`), and whatever else a classifier or another host
 * has decided. Whatever a later version adds is no yes either.
 */
const UNASKED = new Set<unknown>([
  "mode",
  "workingDir",
  "other",
  "subcommandResults",
]);

/** Whether nothing of the project's, and no check, is what asks about a shell command. */
const unasked = (ask: PermissionAsk): boolean =>
  ask.matchedAskRule === undefined &&
  ask.requiresUserInteraction !== true &&
  UNASKED.has(ask.decisionReasonType) &&
  // Of a command in parts the words are those of a check of one part.
  (ask.decisionReasonType !== "subcommandResults" || !ask.decisionReason);

/** The most of Claude Code's reason that a denial repeats. */
const REASON_LIMIT = 600;

/** Why Claude Code asks, as a sentence of a denial; nothing when it does not say. */
function reasonOf({ decisionReason, ...ask }: PermissionAsk): string {
  const said =
    typeof decisionReason === "string"
      ? plainText(decisionReason).replace(/\s+/g, " ").trim()
      : "";
  const by =
    ask.matchedAskRule !== undefined || ask.decisionReasonType === "rule"
      ? " A rule of the settings asks for it."
      : ask.decisionReasonType === "hook"
        ? " A hook of the settings asks for it."
        : "";
  if (!said) return by;
  const reason = capText(said, REASON_LIMIT, "head");
  return `${by} Claude Code's reason: ${reason}${/[.!?]$/.test(reason) ? "" : "."}`;
}

/**
 * The answer to a call that Claude Code would ask a person about, as a
 * `canUseTool` for the worktree `top`, of a launch that may change something.
 * Nobody is there, so it is given at once, with Claude Code's reason, which
 * the agent and so the recording have: some of them say how to write the
 * command so that it passes.
 *
 * A shell command gets a yes when only Claude Code's own mode is what asks
 * (`unasked`): a stage that was given a shell was given it for its task.
 *
 * Claude Code asks before any change under `.claude`, whatever is
 * pre-approved and whatever a hook says, and a project's skills are files of
 * the project like any other: an edit of one that Claude Code itself is what
 * asks about gets a yes too. All else gets a no, as `dontAsk` gives it, and so
 * does an edit that a rule or a hook of the project's wants a person to see,
 * as far as Claude Code says so: of a hook that asks about a skill it does not
 * (seen on 2.1.358), while one that denies, as a deny rule, is never asked
 * about.
 *
 * Each answer says that it is the host's own (`config`): without that a yes
 * reads as a sign that a person is there.
 */
export function answerPermission(top: string) {
  return async (
    tool: string,
    input: Record<string, unknown>,
    ask: PermissionAsk = {},
  ): Promise<Record<string, unknown>> => {
    const edits = EDITING.has(tool);
    if (
      (tool === "Bash" && unasked(ask)) ||
      (edits &&
        typeof input.file_path === "string" &&
        ask.matchedAskRule === undefined &&
        ask.decisionReasonType !== "rule" &&
        ask.decisionReasonType !== "hook" &&
        isSkillFile(input.file_path, top))
    )
      return { behavior: "allow", decisionClassification: "config" };
    return {
      behavior: "deny",
      decisionClassification: "config",
      message: `This ${tool} call needs an approval, and nobody is here to give one.${reasonOf(ask)}${
        edits
          ? " Of the files under .claude, only those in the worktree's own .claude/skills can be changed, each named by its absolute path."
          : ""
      } ${
        tool === "Bash"
          ? "Where the reason says how to write the command so that it passes, write it so. Else do"
          : "Do"
      } not work around it: if the task needs it, say so in your answer.`,
    };
  };
}

/** The SDK's warning that pre-approved tools never reach `canUseTool`. */
const SHADOWED = "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED";

/**
 * `start()`, without that one warning: it says what the adapter means, and
 * Node prints a warning on stderr, over Pi's screen. The SDK gives it while
 * its `query` is called, so it is held back for just that call, in which
 * nothing else runs, and every other warning goes through.
 */
export function withoutShadowWarning<T>(start: () => T): T {
  const emit = process.emitWarning;
  process.emitWarning = ((...args: Parameters<typeof emit>) => {
    const [, options, code] = args as unknown[];
    if ((isObject(options) ? options.code : code) === SHADOWED) return;
    Reflect.apply(emit, process, args);
  }) as typeof emit;
  try {
    return start();
  } finally {
    process.emitWarning = emit;
  }
}

export function createClaudeAdapter(deps: ClaudeDeps = {}): HarnessAdapter {
  const { available, prepare, launchEnv } = claudeRuntime(deps);
  const exitGrace = deps.exitGraceMs ?? EXIT_GRACE_MS;

  /**
   * Starts Claude Code for `request` and returns once it initialized. A
   * launch that cannot be exactly what the stage asked for fails here or
   * on its first turn, never quietly as something else.
   */
  async function open(
    request: HarnessLaunch,
    context: HarnessContext,
  ): Promise<HarnessSession> {
    if (request.tools === undefined)
      throw new Error(
        "the claude harness runs only with an explicit list of tool grants",
      );
    const held = request.exact ? exactModel(request, "claude") : undefined;
    const granted = claudeTools(request.tools);
    // One that is exact and only reads has its grants and nothing beside them:
    // Yield only waits for background work, which it has none of.
    const only = bare(request);
    const optional = only
      ? request.web === true
        ? WEB_TOOLS
        : []
      : optionalTools(granted, request.web === true);
    const offered = [...granted, ...optional];
    const schema = request.schema;
    if (
      schema !== undefined &&
      Buffer.byteLength(JSON.stringify(schema), "utf8") > SCHEMA_ARGUMENT_LIMIT
    )
      throw new Error(
        "the output schema is too large for Claude Code: it is passed as one command-line argument, which must stay under 128 KiB",
      );

    // The probe is a process of this launch: it runs on the launch's host.
    const { executable, sdk } = await prepare(context.host, context.signal);
    const env = launchEnv();

    const instructions =
      request.projectInstructions ?? readProjectInstructions(request.cwd);
    // A stage without a shell or a tool that edits passes no server, and
    // strict mode leaves it none: an MCP tool can have side effects, whatever
    // the project's settings allow.
    const writes = granted.some((tool) => WRITING.has(tool));
    const mcp = writes
      ? readProjectMcp(request.cwd, env)
      : { servers: {}, problems: [] };
    for (const problem of mcp.problems)
      context.emit({ type: "notice", level: "error", lines: [problem] });
    const serverNames = Object.keys(mcp.servers);
    const servers = serverNames.map(serverKey);
    // Isolated, only the project's own skills are listed to the model. The
    // Skill tool exists only when `tools` names it.
    // One that is exact and only reads is listed none and has no Skill tool: a
    // skill is the repository's way to have an agent do more than it was asked.
    const skills = only
      ? []
      : request.isolated
        ? projectSkills(request.cwd)
        : undefined;
    const skill = skills === undefined || skills.length > 0;
    const append = [request.systemPrompt.trim(), instructions.text]
      .filter((part) => part !== "")
      .join("\n\n");
    const top = worktreeDirectories(request.cwd)[0] ?? request.cwd;
    let root = top;
    try {
      // The system's own resolution, by which `isSkillFile` goes too.
      root = fs.realpathSync.native(top);
    } catch {}

    const controller = new AbortController();
    let hosted: HostedProcess | undefined;
    let spawnFailure: { error: unknown } | undefined;
    /** Fails the launch while it still waits for Claude Code to initialize. */
    let refuseLaunch: (error: unknown) => void = () => {};
    let reportClosed: (exit: ProcessExit) => void = () => {};
    const processClosed = new Promise<ProcessExit>((resolve) => {
      reportClosed = resolve;
    });

    const options: Record<string, unknown> = {
      cwd: request.cwd,
      pathToClaudeCodeExecutable: executable,
      persistSession: false,
      abortController: controller,
      // Denies every call nothing pre-approved: there is nobody to ask. For a
      // stage that edits or has a shell the adapter answers.
      ...(writes
        ? { permissionMode: "default", canUseTool: answerPermission(root) }
        : { permissionMode: "dontAsk" }),
      // Explicit: unset beside a custom spawn, the settings go on argv.
      settingsDelivery: "initialize",
      // Each block's deltas, for the live view; only whole messages are kept.
      includePartialMessages: true,
      tools: skill ? [...offered, "Skill"] : offered,
      // An `@path` in a prompt attaches that file, whatever the grants are:
      // without Read, a prompt is only ever words.
      ...(granted.includes("Read") ? {} : { verbatimPrompts: true }),
      // `tools` caps the built-ins; an MCP tool is governed by rules alone.
      allowedTools: [...offered, ...servers.map((name) => `mcp__${name}`)],
      settingSources: request.isolated
        ? ["project"]
        : ["user", "project", "local"],
      // User and local servers live outside every setting source.
      strictMcpConfig: true,
      ...(serverNames.length > 0 ? { mcpServers: mcp.servers } : {}),
      ...(skills === undefined ? {} : { skills }),
      settings: {
        // Empty hides it: what a commit's message ends with is the
        // repository's to say, and Claude Code would have it name Claude.
        attribution: { commit: "", pr: "" },
        // A project's hook is a command: none runs for an exact launch that
        // only reads, nor its status line. The project's settings still
        // load, since its deny rules are among them.
        ...(only ? { disableAllHooks: true } : {}),
        // Each reply is held to the model: no fallback, as far as a setting
        // says it.
        ...(request.exact ? { fallbackModel: [] } : {}),
        ...(request.isolated
          ? {
              syncClaudeAiSkills: false,
              syncClaudeAiPlugins: false,
              // Auto memory is independent of the setting sources.
              autoMemoryEnabled: false,
            }
          : {}),
        // The instructions are appended below; Claude Code loads none of
        // its own, nested ones included. Isolated, that is every such file;
        // otherwise only the worktree's, so the user's own still load.
        claudeMdExcludes: instructionExcludes(
          instructions.files,
          request.isolated ? undefined : root,
        ),
      },
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        ...(append === "" ? {} : { append }),
      },
      ...(request.model === undefined ? {} : { model: request.model }),
      ...thinkingOptions(request.thinking),
      ...(schema === undefined
        ? {}
        : { outputFormat: { type: "json_schema", schema } }),
      spawnClaudeCodeProcess(spawn: ClaudeSpawnOptions) {
        try {
          const started = spawnClaude(
            context.host,
            spawn,
            notedShells(request.shells, env),
          );
          hosted = started.hosted;
          void started.hosted.closed.then(reportClosed);
          return started.process;
        } catch (error) {
          spawnFailure = { error };
          refuseLaunch(error);
          throw error;
        }
      },
    };

    const input = createInput();
    const query = withoutShadowWarning(() =>
      sdk.query({ prompt: input.messages, options }),
    );

    let initialized: unknown;
    try {
      const died = processClosed.then((exit) => {
        throw new Error(
          exit.error ??
            `Claude Code exited ${
              exit.code === null ? "abnormally" : `with status ${exit.code}`
            } before it initialized`,
        );
      });
      died.catch(() => {});
      // A launch refused or cancelled before any process exists has no exit
      // to wait for, and nothing says the SDK reports it.
      const stopped = new Promise<never>((_, reject) => {
        refuseLaunch = reject;
        const cancelled = (): void => reject(new LaunchCancelled());
        if (context.signal.aborted) cancelled();
        else
          context.signal.addEventListener("abort", cancelled, { once: true });
      });
      stopped.catch(() => {});
      if (spawnFailure !== undefined) refuseLaunch(spawnFailure.error);
      initialized = await Promise.race([
        query.initializationResult(),
        died,
        stopped,
      ]);
      if (
        serverNames.length > 0 &&
        !(isObject(initialized) && initialized.mcp_servers_applied === true)
      )
        throw new Error(
          `Claude Code did not take the stage's MCP servers (${serverNames.join(", ")}) at launch`,
        );
    } catch (error) {
      input.end();
      controller.abort();
      // What the host said of the spawn, a cancellation included, is the
      // cause; the SDK's own error only wraps it.
      throw spawnFailure?.error ?? error;
    }

    const expected: ExpectedTools = {
      granted,
      optional,
      skill,
      structured: schema !== undefined,
      servers,
    };
    const normalizer = createClaudeNormalizer(executable);
    const outage = createClaudeOutage();
    /** The running turn's answer, once. */
    let settleTurn: ((outcome: HarnessOutcome) => void) | undefined;
    /** Why the session cannot go on, whatever Claude Code does next. */
    let fatal: string | undefined;
    let closing = false;
    /** This adapter aborted the SDK: what its stream throws next is expected. */
    let aborting = false;
    /** Claude Code outstayed its closed input, and was ended for it. */
    let forced = false;
    /** The last result was an error: the iterator throws what it said. */
    let failedResult = false;
    /** Set once the query's stream ended: how the process went. */
    let gone: HarnessExit | undefined;
    /** An exact launch's turn had a reply that the model it is held to wrote. */
    let replied = false;
    /** What the turn's last reply with words said: all there is of one that is cut off. */
    let partial = "";

    function settle(outcome: HarnessOutcome): void {
      const resolve = settleTurn;
      settleTurn = undefined;
      resolve?.(outcome);
    }

    /** A turn's `result` message as its outcome. */
    function answer(result: Record<string, unknown>): HarnessOutcome {
      // Cumulative over the session's turns, side calls included. A crash
      // result may carry zeroes, which say nothing.
      const sum = totalTokens(result.modelUsage);
      const reported: { tokens?: TokenUsage } =
        sum !== undefined &&
        sum.input + sum.output + sum.cacheRead + sum.cacheWrite > 0
          ? { tokens: sum }
          : {};
      const output = typeof result.result === "string" ? result.result : "";
      failedResult = !(
        result.subtype === "success" && result.is_error !== true
      );
      if (!failedResult)
        return {
          ok: true,
          output,
          exitCode: null,
          ...(result.stop_reason === "max_tokens"
            ? { cut: true as const }
            : {}),
          ...reported,
          ...(schema === undefined
            ? {}
            : {
                // Already past Claude Code's own retries; the runner
                // validates it against the original schema.
                structured:
                  result.structured_output === undefined
                    ? { error: "Claude Code returned no structured output" }
                    : { value: result.structured_output },
              }),
        };
      const errors = Array.isArray(result.errors)
        ? result.errors.filter((item) => typeof item === "string").join("; ")
        : "";
      const subtype =
        typeof result.subtype === "string" ? result.subtype : "error";
      const kind = outage.of(result);
      return {
        ok: false,
        output: output || partial,
        exitCode: null,
        error:
          subtype === "success"
            ? output || "Claude Code reported an error"
            : `Claude Code ended the turn with ${subtype}${errors === "" ? "" : `: ${errors}`}`,
        ...(kind === undefined ? {} : { outage: kind }),
        ...reported,
      };
    }

    /** Ends the session on something no later turn may paper over. */
    function fail(reason: string): void {
      fatal ??= reason;
      settle({ ok: false, output: "", exitCode: null, error: fatal });
      input.end();
      aborting = true;
      controller.abort();
    }

    function consume(message: unknown): void {
      for (const event of normalizer.message(message)) context.emit(event);
      outage.message(message);
      if (!isObject(message)) return;
      if (message.type === "system" && message.subtype === "init") {
        const mismatch = toolMismatch(
          Array.isArray(message.tools)
            ? message.tools.filter((tool) => typeof tool === "string")
            : [],
          expected,
        );
        if (mismatch !== undefined) fail(mismatch);
      } else if (message.type === "assistant") {
        const wrong = held && anotherModel(held, message);
        if (wrong) {
          fail(wrong);
          return;
        }
        // One that Claude Code made up says why there is none.
        if (replyModel(message) !== SYNTHETIC)
          partial = textOf(message) || partial;
        if (held !== undefined) {
          const by = replyModel(message);
          replied ||= by !== undefined && by !== SYNTHETIC;
        }
      } else if (message.type === "result") {
        const outcome = answer(message);
        // An answer is the model's only where a reply of the turn was seen
        // to be: a result alone, or after Claude Code's own words, names
        // nobody. What failed says so as it is.
        settle(
          held !== undefined && outcome.ok && !replied
            ? {
                ok: false,
                output: "",
                exitCode: null,
                error: `no reply of ${held} came before the answer, so it was dropped`,
              }
            : outcome,
        );
        replied = false;
      }
    }

    let streamFailure: { error: unknown } | undefined;
    const stream = (async () => {
      try {
        for await (const message of query) consume(message);
      } catch (error) {
        // After an error result the iterator throws what the result said.
        streamFailure = { error };
      }
    })();

    /** The process's end, awaited a while and then forced. */
    async function closed(child: HostedProcess): Promise<ProcessExit> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const exit = await Promise.race([
        child.closed,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), exitGrace);
          timer.unref?.();
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (exit !== undefined) return exit;
      forced = true;
      child.terminate();
      return child.closed;
    }

    /**
     * Ends a Claude Code that outstays its closed input. The SDK's iterator
     * ends only once the process has, so this cannot wait for the stream.
     */
    let leaving: ReturnType<typeof setTimeout> | undefined;
    function leave(): void {
      if (leaving !== undefined || gone !== undefined) return;
      leaving = setTimeout(() => {
        if (gone !== undefined) return;
        aborting = true;
        forced = true;
        hosted?.terminate();
        controller.abort();
      }, exitGrace);
      leaving.unref?.();
    }

    const exited = stream.then(async (): Promise<HarnessExit> => {
      input.end();
      const exit = hosted === undefined ? undefined : await closed(hosted);
      if (leaving !== undefined) clearTimeout(leaving);
      // A stream that failed on its own, after an answer that was fine, is
      // the harness failing: nobody asked it to stop, and no error result
      // said why.
      const failure =
        exit?.error ??
        (streamFailure !== undefined && !aborting && !failedResult
          ? errorText(streamFailure.error)
          : undefined);
      gone = {
        exitCode: exit?.code ?? null,
        ...(failure === undefined ? {} : { error: failure }),
        ...(forced ? { forced } : {}),
      };
      // A turn the stream ended under never got its result.
      settle(lost());
      return gone;
    });

    /** What a turn amounts to when Claude Code is gone without answering it. */
    function lost(): HarnessOutcome {
      const error =
        fatal ??
        gone?.error ??
        (streamFailure === undefined
          ? undefined
          : errorText(streamFailure.error));
      return {
        ok: false,
        output: fatal === undefined ? partial : "",
        exitCode: gone?.exitCode ?? null,
        ...(error === undefined ? {} : { error }),
      };
    }

    // Graceful first: the interrupt stops the turn, and aborting the
    // controller closes stdin, after which the SDK's forwarded signal ends
    // the group. The runner terminates it whatever comes of this.
    const abort = (): void => {
      aborting = true;
      void query.interrupt().catch(() => {});
      controller.abort();
    };
    if (context.signal.aborted) abort();
    else context.signal.addEventListener("abort", abort, { once: true });

    return {
      send(prompt) {
        if (settleTurn !== undefined)
          return Promise.reject(new Error("a turn is already running"));
        if (gone !== undefined || fatal !== undefined)
          return Promise.resolve(lost());
        if (closing)
          return Promise.resolve({
            ok: false,
            output: "",
            exitCode: null,
            error: "the Claude Code session's input is closed",
          });
        return new Promise<HarnessOutcome>((resolve) => {
          settleTurn = resolve;
          partial = "";
          outage.turn();
          input.push(prompt);
        });
      },
      close() {
        closing = true;
        input.end();
        leave();
        return exited.then(() => {});
      },
      exited,
    };
  }

  return {
    // Concrete ids only: an alias would let a frozen row drift.
    models: [
      "claude-opus-5-6",
      "claude-opus-5-5",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-2",
    ],
    defaultModel: "claude-opus-5-5",
    thinking: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    available,
    projectInstructions: readProjectInstructions,

    async run(request, context) {
      const { prompt, ...launch } = request;
      const session = await open(launch, context);
      const outcome = await session.send(prompt);
      // The answer is in: Claude Code leaves on its own once its input ends.
      await session.close();
      const exit = await session.exited;
      const exitCode = exit.exitCode ?? outcome.exitCode;
      // An error the turn already reported stands as it was said.
      if (!outcome.ok || outcome.error !== undefined) {
        const { outage, ...failed } = outcome;
        // Claude Code leaves with 1 after an error result. One that died in
        // another way failed by itself, whatever its turn had met.
        const left =
          exit.forced ||
          (exit.error === undefined && (exitCode === 0 || exitCode === 1));
        return {
          ...failed,
          ...(outage !== undefined && left ? { outage } : {}),
          exitCode,
        };
      }
      // An answer is not a run that ended well: a stream that then failed,
      // or a Claude Code that left unsuccessfully, fails it.
      if (exit.error !== undefined)
        return { ...outcome, ok: false, exitCode, error: exit.error };
      return { ...outcome, ok: exitCode === null || exitCode === 0, exitCode };
    },

    launch: open,
  };
}

export const claudeAdapter: HarnessAdapter = createClaudeAdapter();
