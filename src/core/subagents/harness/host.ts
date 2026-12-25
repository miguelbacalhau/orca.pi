/**
 * The process host: the one place a harness's processes are started, whatever
 * the adapter. A host is bound to one absolute target worktree and one
 * launch. Each process runs behind `core/execution`'s shell gate in its own
 * group, so a parent that dies takes the group with it, and a launch that was
 * cancelled first never starts: `spawn` refuses once `stop` was called, and
 * the gate opens only after a final check with the owner.
 *
 * The host also ends what it started. `stop` sends TERM to every live group
 * and KILL five seconds later; a command that exits has whatever it left in
 * its group killed; `drain` resolves once every process closed and its group
 * is verified gone.
 */
import { spawn } from "node:child_process";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  assertProcessGroupStopped,
  DUPLEX_STDIO,
  GATED_STDIO,
  gatedCommand,
  ownGroup,
  quitting,
  signalGroup,
} from "../../execution/api.ts";

/** How long a TERM'd group gets to exit before it is KILLed. */
export const SIGKILL_GRACE_MS = 5000;

/** How much of a line of stderr that does not end is kept: its last part. */
const STDERR_LINE_LIMIT = 64 * 1024;

/** The writable end of a child's pipe, as much of it as the host uses. */
export interface ChildPipe {
  write(data: string | Uint8Array): unknown;
  end(): unknown;
  destroy(): unknown;
  /** What was written and has not left yet, in bytes; a fake may not say. */
  readonly writableLength?: number;
  on(event: "error", listener: (error: Error) => void): unknown;
}

/** Minimal structural view of a spawned child, satisfiable by a test fake. */
export interface SpawnedChild {
  pid?: number | undefined;
  stdin?: ChildPipe | null;
  stdout: NodeJS.EventEmitter | null;
  stderr: NodeJS.EventEmitter | null;
  /** Every pipe by descriptor; a duplex child's protocol pipe is at 4. */
  stdio?: readonly unknown[];
  on(event: string, listener: (...args: never[]) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface SpawnChildOptions {
  cwd: string;
  /** Absent: the child inherits this process's environment. */
  env?: NodeJS.ProcessEnv;
  shell: false;
  stdio: readonly ("ignore" | "pipe")[];
  detached?: boolean;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: SpawnChildOptions,
) => SpawnedChild;

/** Everything the host asks of the operating system, so a test can stand in. */
export interface HostSystem {
  spawn: SpawnFn;
  /** Whether a child runs behind the shell gate, leading its own group. */
  gated: boolean;
  /** Signals the child's group; false when the signal could not be sent. */
  signal(child: SpawnedChild, signal: NodeJS.Signals): boolean;
  /** Kills whatever an exited command left behind in its group. */
  reap(child: SpawnedChild): void;
  /** Resolves once the child's group is gone, and rejects if it will not go. */
  stopped(child: SpawnedChild): Promise<void>;
  /**
   * Lists the group the child leads as one of this process, which ends them
   * all as it quits (`ownGroup`); what it returns is called once the child
   * exited. Absent where a child leads no real group.
   */
  own?(child: SpawnedChild, lasting: boolean): () => void;
}

// node's ChildProcess has overloaded `on` signatures that do not line up with
// the structural `SpawnedChild` a test fake can implement; the mismatch is
// confined to this one adapter.
const nodeSpawn: SpawnFn = (command, args, options) =>
  spawn(command, args, {
    ...options,
    stdio: [...options.stdio],
  }) as unknown as SpawnedChild;

/**
 * The real system. POSIX gates every child. Windows has no gate, so a child
 * there runs directly and is signalled through its handle alone; the runner
 * refuses an owned launch on it.
 */
export function hostSystem(platform: string = process.platform): HostSystem {
  if (platform === "win32")
    return {
      spawn: nodeSpawn,
      gated: false,
      signal: (child, signal) => child.kill(signal),
      reap: () => {},
      stopped: async () => {},
    };
  return {
    spawn: nodeSpawn,
    gated: true,
    signal: (child, signal) => {
      if (!child.pid) return child.kill(signal);
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch {
        // During startup the detached group may not exist yet. The handle
        // can still signal the gate, which leads it.
        return child.kill(signal);
      }
    },
    reap: (child) => {
      if (child.pid) signalGroup(child.pid, "SIGKILL");
    },
    stopped: (child) => assertProcessGroupStopped(child.pid),
    own: (child, lasting) => ownGroup(child.pid, lasting),
  };
}

/**
 * A system around an injected `spawn`: the child is whatever the caller made
 * up, so it is signalled through its own handle and no real group is touched.
 */
export function injectedSystem(spawnChild: SpawnFn): HostSystem {
  return {
    spawn: spawnChild,
    gated: true,
    signal: (child, signal) => child.kill(signal),
    reap: () => {},
    stopped: async () => {},
  };
}

/** How one hosted process ended. */
export interface ProcessExit {
  code: number | null;
  /** Set when it never started, or could not be signalled and was given up on. */
  error?: string;
}

export interface HostedProcess {
  readonly pid: number | undefined;
  /** The command's stdin: the protocol pipe of a duplex spawn, else null. */
  readonly stdin: ChildPipe | null;
  readonly stdout: NodeJS.EventEmitter | null;
  /** Resolves after the process exited and its streams ended. Never rejects. */
  readonly closed: Promise<ProcessExit>;
  /**
   * Ends this process alone, as `stop` ends them all: TERM to its group,
   * KILL five seconds later. For a harness whose own client decides when
   * its process must go, as an SDK does once its graceful close ran out.
   */
  terminate(): void;
}

export interface HostSpawnOptions {
  command: string;
  args: string[];
  /** The cwd an SDK hands back; the launch fails unless it is the host's own. */
  cwd?: string;
  /** Replaces the child's environment. Absent: this process's is inherited. */
  env?: NodeJS.ProcessEnv;
  /** Connect a protocol pipe to the command's stdin instead of /dev/null. */
  duplex?: boolean;
}

/** What an adapter sees of the host. */
export interface ProcessHost {
  /** The absolute target worktree every process of this launch runs in. */
  readonly cwd: string;
  /**
   * Starts `command` in `cwd`. Throws `LaunchCancelled` once the launch was
   * stopped, and whatever `check` throws when the owner no longer accepts it.
   */
  spawn(options: HostSpawnOptions): HostedProcess;
}

/** The runner's side of the host. */
export interface OwnedHost extends ProcessHost {
  /** Refuses every later spawn; what is running is left alone. */
  refuse(): void;
  /** Refuses every later spawn and terminates what is running: TERM, then KILL. */
  stop(): void;
  /** Resolves once every process closed and its group is gone. */
  drain(): Promise<void>;
  /** The status of the process that closed last, or null. */
  readonly exitCode: number | null;
  /** Set when a process could not be signalled: it may still be running. */
  readonly lost: string | undefined;
}

export interface HostOptions {
  cwd: string;
  system: HostSystem;
  /** The owner's last word before a gate opens: throws to refuse the launch. */
  check?(): void;
  /**
   * Its processes are sessions of ours, which end their own children as this
   * process quits and get the time for it (`QUIT_SESSION_MS`).
   */
  lasting?: boolean;
  onSpawn?(pid: number | undefined): void;
  onStderr?(lines: string[]): void;
  /** An error a running process survived, such as an undeliverable signal. */
  onError?(message: string): void;
}

/** A spawn refused because its launch was cancelled before it started. */
export class LaunchCancelled extends Error {
  constructor() {
    super("launch cancelled before it started");
    this.name = "LaunchCancelled";
  }
}

interface Entry {
  child: SpawnedChild;
  command: string;
  done: Promise<ProcessExit>;
  spawned: boolean;
  exited: boolean;
  closed: boolean;
  stopRequested: boolean;
  escalated: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export function createProcessHost(options: HostOptions): OwnedHost {
  const { system } = options;
  if (!path.isAbsolute(options.cwd))
    throw new Error(`process host needs an absolute cwd, got ${options.cwd}`);
  const cwd = path.resolve(options.cwd);
  const entries: Entry[] = [];
  let stopped = false;
  let exitCode: number | null = null;
  let lost: string | undefined;

  /** Signals the group, reporting an undeliverable signal to a live process. */
  function send(entry: Entry, signal: NodeJS.Signals): boolean {
    const delivered = system.signal(entry.child, signal);
    if (!delivered && !entry.closed && !entry.exited)
      options.onError?.(
        signalFailureMessage(signal, entry.command, entry.child.pid),
      );
    return delivered;
  }

  /** KILLs a group that survived TERM; once per process. */
  function escalate(entry: Entry): boolean {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.escalated) return false;
    entry.escalated = true;
    return send(entry, "SIGKILL");
  }

  function terminate(entry: Entry): void {
    if (entry.closed || entry.stopRequested) return;
    entry.stopRequested = true;
    send(entry, "SIGTERM");
    entry.timer = setTimeout(() => {
      // A delivered signal says nothing about an exit: only a process still
      // open has outlived TERM.
      if (!entry.closed) escalate(entry);
    }, SIGKILL_GRACE_MS);
    // The timer must never hold the parent (or a test run) open; a close
    // clears it.
    entry.timer.unref?.();
  }

  function start(spawnOptions: HostSpawnOptions): HostedProcess {
    // A process that quits starts nothing more.
    if (stopped || quitting()) throw new LaunchCancelled();
    if (
      spawnOptions.cwd !== undefined &&
      path.resolve(spawnOptions.cwd) !== cwd
    )
      throw new Error(
        `spawn cwd ${spawnOptions.cwd} differs from the target worktree ${cwd}`,
      );
    options.check?.();
    const { command, args, duplex = false } = spawnOptions;
    const env = spawnOptions.env === undefined ? {} : { env: spawnOptions.env };
    let child: SpawnedChild;
    try {
      child = system.gated
        ? system.spawn("/bin/sh", gatedCommand(command, args, { duplex }), {
            cwd,
            ...env,
            shell: false,
            stdio: duplex ? DUPLEX_STDIO : GATED_STDIO,
            detached: true,
          })
        : system.spawn(command, args, {
            cwd,
            ...env,
            shell: false,
            stdio: [duplex ? "pipe" : "ignore", "pipe", "pipe"],
          });
    } catch (error) {
      throw new Error(spawnFailureMessage(command, error));
    }
    const disown = system.gated
      ? system.own?.(child, options.lasting === true)
      : undefined;

    const lifeline = system.gated ? (child.stdin ?? null) : null;
    const protocol = !duplex
      ? null
      : system.gated
        ? ((child.stdio?.[4] as ChildPipe | null | undefined) ?? null)
        : (child.stdin ?? null);
    lifeline?.on("error", () => {});
    protocol?.on("error", () => {});

    let resolveDone: (exit: ProcessExit) => void = () => {};
    const entry: Entry = {
      child,
      command,
      done: new Promise<ProcessExit>((resolve) => {
        resolveDone = resolve;
      }),
      spawned: false,
      exited: false,
      closed: false,
      stopRequested: false,
      escalated: false,
      timer: undefined,
    };
    entries.push(entry);

    /** The first terminal transition wins; `error` and `close` can both fire. */
    function finish(exit: ProcessExit): void {
      if (entry.closed) return;
      entry.closed = true;
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.timer = undefined;
      flushStderr();
      exitCode = exit.code;
      resolveDone(exit);
    }

    // stderr is no protocol: it is decoded and split into lines here, for
    // every adapter. One decoder per stream holds a split multibyte character
    // back until its last byte arrives.
    const decoder = new StringDecoder("utf8");
    let stderrBuffer = "";
    child.stderr?.on("data", (chunk: unknown) => {
      stderrBuffer += Buffer.isBuffer(chunk)
        ? decoder.write(chunk)
        : String(chunk);
      const parts = stderrBuffer.split("\n");
      stderrBuffer = (parts.pop() ?? "").slice(-STDERR_LINE_LIMIT);
      const lines = parts.filter((part) => part.trim() !== "");
      if (lines.length > 0) options.onStderr?.(lines);
    });
    function flushStderr(): void {
      stderrBuffer += decoder.end();
      if (stderrBuffer.trim() !== "") options.onStderr?.([stderrBuffer]);
      stderrBuffer = "";
    }

    // Node emits `spawn` once the child is actually running. It is the only
    // way to tell the two kinds of `error` apart: before it, the process
    // never started; after it, the child is alive and the error is about
    // something else, most often a signal that could not be delivered.
    child.on("spawn", () => {
      entry.spawned = true;
    });
    // Nothing the command started may outlive it, a TERM-ignoring grandchild
    // included, and a leftover holding the pipes open would hold `close`
    // back.
    child.on("exit", () => {
      entry.exited = true;
      if (system.gated) system.reap(child);
      // Its id may be another group's from here on.
      disown?.();
    });
    child.on("close", (code: number | null) => {
      if (system.gated) system.reap(child);
      // The group was killed first, so no watchdog is left to act on the
      // lifeline closing.
      lifeline?.destroy();
      protocol?.destroy();
      finish({ code });
    });
    child.on("error", (error: Error) => {
      const detail = error instanceof Error ? error.message : String(error);
      if (!entry.spawned) {
        finish({ code: null, error: spawnFailureMessage(command, error) });
        return;
      }
      if (entry.closed) return;
      // Past `spawn` the child is alive and will still emit `close`, so the
      // error is reported but ends nothing on its own.
      options.onError?.(detail);
      if (!entry.stopRequested) return;
      // The termination signal did not reach the child. Escalate at once
      // rather than waiting out the grace period, and only when even KILL
      // cannot be delivered say the truth: the child is beyond reach and may
      // still be running.
      if (escalate(entry)) return;
      lost = `${signalFailureMessage("SIGKILL", command, child.pid)}: ${detail}`;
      finish({ code: null, error: lost });
    });

    options.onSpawn?.(child.pid);
    if (system.gated) {
      try {
        if (!lifeline) throw new Error("registration gate has no stdin");
        // The callbacks above ran since the first look: ask again.
        if (stopped) throw new LaunchCancelled();
        options.check?.();
      } catch (error) {
        // The gate reads EOF before any permit and runs nothing.
        entry.stopRequested = true;
        if (lifeline) lifeline.end();
        else send(entry, "SIGKILL");
        throw error;
      }
      // Never end the lifeline while the child lives: EOF would start the
      // gate's escalation.
      lifeline.write("go\n");
    }
    return {
      pid: child.pid,
      stdin: protocol,
      stdout: child.stdout,
      closed: entry.done,
      terminate: () => terminate(entry),
    };
  }

  return {
    cwd,
    spawn: start,
    refuse() {
      stopped = true;
    },
    stop() {
      stopped = true;
      for (const entry of entries) terminate(entry);
    },
    async drain() {
      await Promise.all(entries.map((entry) => entry.done));
      await Promise.all(entries.map((entry) => system.stopped(entry.child)));
    },
    get exitCode() {
      return exitCode;
    },
    get lost() {
      return lost;
    },
  };
}

/** The failure message for a command that never started, always naming it. */
function spawnFailureMessage(command: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `failed to spawn "${command}": ${detail}`;
}

/** The message for a signal the running child could not be sent. */
function signalFailureMessage(
  signal: NodeJS.Signals,
  command: string,
  pid: number | undefined,
): string {
  const target =
    pid === undefined
      ? `"${command}" child`
      : `"${command}" child (pid ${pid})`;
  return `failed to send ${signal} to ${target}, it may still be running`;
}
