/**
 * The contract between the runner and a harness adapter. The runner owns the
 * lifecycle (recording, registration, cancellation, settlement); an adapter
 * only translates one request into a launch on the `ProcessHost` it is
 * handed, reports what the harness streams, and returns what it answered.
 * A launch is one-shot (`run`) or a session that takes its prompts one turn
 * at a time (`launch`).
 */
import type { TSchema } from "typebox";
import type { HarnessEvent, TokenUsage } from "../events.ts";
import type { ThinkingLevel } from "../types.ts";
import type { ProcessHost } from "./host.ts";

/** One launch, with every choice already resolved by the runner. */
export interface HarnessRequest {
  prompt: string;
  /** The agent definition's instructions; may be blank. */
  systemPrompt: string;
  /** The absolute target worktree, the same one the host is bound to. */
  cwd: string;
  /** Omitted when no source names one: the harness uses its own default. */
  model?: string;
  /** The provider `model` is one of, when the spawn said it: pi looks the id up there alone. */
  provider?: string;
  thinking?: ThinkingLevel;
  /**
   * It runs `model` or fails. One that has neither a shell nor a tool that
   * edits also has nothing beside its grants, and nothing of the project's
   * that runs (`bare` in `exact.ts`).
   */
  exact?: boolean;
  /**
   * The file of an extension of Orca's that a pi child loads beside its
   * model's own. Its tools are granted by name, as pi's are.
   */
  extension?: string;
  /** Every shell the launch gives a command writes its pid and the time there (`agentShells`). */
  shells?: string;
  /** Built-in tool grants; an empty list means none, absent means unrestricted. */
  tools?: readonly string[];
  /**
   * Let it search and read the web, on a harness that has tools for it. One
   * that has none, as pi, runs the launch without.
   */
  web?: boolean;
  /**
   * Run without the user's own setup. A pi child never loads discovered
   * extensions, whatever this says.
   */
  isolated: boolean;
  /** Trust the target worktree for this launch only. */
  approve: boolean;
  /** When set, the answer must be a value conforming to it. */
  schema?: TSchema;
  /**
   * What the adapter's own `projectInstructions` found for `cwd`, read once
   * by the runner so that what the recording names is what the harness got.
   */
  projectInstructions?: ProjectInstructions;
}

/**
 * The repository's instruction files a harness is handed by the adapter
 * rather than left to load on its own.
 */
export interface ProjectInstructions {
  /** Each file's real path, in the order `text` holds them. */
  files: readonly string[];
  /** What is appended to the harness's instructions; `""` with no file. */
  text: string;
}

/**
 * A session's launch: a request without its prompt. Its `schema` is fixed
 * here for every turn, since a harness may only take one when it starts.
 */
export type HarnessLaunch = Omit<HarnessRequest, "prompt">;

export interface HarnessContext {
  /** Every process of the launch starts here, never through a spawn of the adapter's own. */
  host: ProcessHost;
  /**
   * Aborts when the owner cancels: the adapter asks its harness to stop
   * gracefully. The runner terminates the process group regardless.
   */
  signal: AbortSignal;
  /** Reports one normalized event of the session (`../events.ts`). */
  emit(event: HarnessEvent): void;
}

/** A schema request's answer before validation: the value, or why none parsed. */
export type StructuredAnswer = { value: unknown } | { error: string };

/**
 * What a harness holds an outage for: "certain" to pass at some time, or
 * "doubtful", when what it was told also fits a failure that lasts.
 */
export type OutageKind = "certain" | "doubtful";

/** What the harness answered. A thrown error is a launch that failed instead. */
export interface HarnessOutcome {
  /** Whether the harness itself ended cleanly, by its exit status or protocol. */
  ok: boolean;
  /** The final assistant text, or `""`. */
  output: string;
  /**
   * The harness's own report of a failed run, most often its final reply's
   * error. A failure whatever `ok` says.
   */
  error?: string;
  /** The final reply ended at the most its model may write, so `output` is not all of it. */
  cut?: true;
  /**
   * Set beside `error` when the network or the provider failed, and not the
   * run: the same request may pass later (`outage.ts`).
   */
  outage?: OutageKind;
  exitCode: number | null;
  /**
   * The harness's own final totals, when it reports them: they replace the
   * counts summed off the stream. A session's turn reports the session's
   * totals so far, never the turn's alone; one that ended without a report
   * has none, since an earlier turn's would leave its own replies out.
   */
  tokens?: TokenUsage;
  /** Set for a schema request that ended cleanly; the runner validates it. */
  structured?: StructuredAnswer;
}

/**
 * A launched session. Turns never overlap: the runner sends one only after
 * the one before settled.
 */
export interface HarnessSession {
  /**
   * Sends one turn and resolves with what the harness answered it, as `run`
   * does for a one-shot launch: once the harness will do no more for the
   * turn on its own. A harness that ended meanwhile answers `ok: false`.
   */
  send(prompt: string): Promise<HarnessOutcome>;
  /**
   * Asks the harness to end in order, no turn running, and resolves once
   * its process is gone. The runner terminates one that will not go.
   */
  close(): Promise<void>;
  /**
   * Resolves, never rejects, once the harness's process is gone, however
   * it went: closed, terminated, or dead on its own between two turns,
   * which is how the runner learns that an idle session is over. `error`
   * also carries what the adapter could not clean up after it.
   */
  exited: Promise<HarnessExit>;
}

/** How a session's harness process ended. */
export interface HarnessExit {
  exitCode: number | null;
  error?: string;
  /** The adapter ended it, since it outstayed its closed input. */
  forced?: true;
}

export type Availability = { ok: true } | { ok: false; reason: string };

export interface HarnessAdapter {
  /**
   * The models a configuration may pin on this harness. Absent when the
   * spawning session's own model registry lists them, as pi's does.
   */
  models?: readonly string[];
  /**
   * The model a row that pins none runs on. Absent when only the session
   * can say (pi) or the harness has no default a contract could name: such
   * a row then needs an explicit model.
   */
  defaultModel?: string;
  /**
   * The thinking levels the harness accepts. A child inherits the spawning
   * session's level only when it is one of these.
   */
  thinking: readonly ThinkingLevel[];
  /**
   * Whether the harness can be launched at all: its executable, version and
   * packages. Never a login or credential check: the harness owns those.
   */
  available(env: NodeJS.ProcessEnv): Promise<Availability>;
  /**
   * The project instructions the adapter supplies to a launch in `cwd`
   * itself. Absent on a harness that loads its own, as pi does. The runner
   * calls it once per launch, records the files on the first
   * `session.input` and hands the result back on the request.
   */
  projectInstructions?(cwd: string): ProjectInstructions;
  run(
    request: HarnessRequest,
    context: HarnessContext,
  ): Promise<HarnessOutcome>;
  /**
   * Opens a session that takes its prompts one turn at a time, each turn
   * answered like a one-shot run against the launch's schema. Absent on a
   * harness that only runs one-shot. `context.signal` aborts the turn that
   * is running.
   */
  launch?(
    request: HarnessLaunch,
    context: HarnessContext,
  ): Promise<HarnessSession>;
}

export type { HarnessEvent } from "../events.ts";
