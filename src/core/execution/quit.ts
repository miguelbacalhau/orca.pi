import { type ChildProcess, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  family,
  type Listed,
  listProcessesNow,
  type Started,
  signalGroup,
  startedBy,
} from "./groups.ts";

/**
 * Quitting: the process ends now, and nothing it started outlives it.
 *
 * Every child that leads a group of its own is listed here from its spawn
 * until it exited (`ownGroup`), by whoever starts one: a group nobody lists is
 * not known to be ours, and is never signalled from here. One that exited is
 * listed no more, since its id may be another's from then on.
 *
 * `beginQuit` is called the moment the process is known to end, by the key
 * that quits or by Pi's `session_shutdown` with reason `quit`, whichever is
 * first. It notes which processes descend from the listed ones, tells whoever
 * runs something (`onQuit`), so that each stops its own in order and records
 * that, and then gives no group long: one that is still listed gets TERM
 * `QUIT_TERM_MS` after the quit began and KILL at `QUIT_KILL_MS`, with every
 * group its descendants made for themselves, also those of a parent that is
 * gone by then. A session of ours, which ends its own children by this very
 * rule, has until `QUIT_SESSION_MS`. A command that was started while the
 * process quit, by what ends something in order, runs until the exit.
 *
 * Whoever waits for something to end as the process quits waits through
 * `quitWait`, which gives up at `QUIT_LIMIT_MS`: what has not ended in order by
 * then is left as a crash leaves it, to the recovery that reads the records.
 *
 * However the process ends, at its exit every listed group is killed, with
 * what descends from it: the shell gate would only do that five seconds on.
 * And where the user quit by a key, the process exits `QUIT_EXIT_MS` after it
 * whatever still holds Pi back, a tool that heeds no abort for one.
 *
 * Process state on `globalThis`, like the live agents: a child started before
 * a `/reload` is one of the process, not of the load that started it.
 */

/** When a group that nobody ended gets TERM, from the quit's start. */
export const QUIT_TERM_MS = 200;
/** When what is left of it is killed. */
export const QUIT_KILL_MS = 400;
/**
 * How long an end in order is waited for: the children are gone by then, and
 * what is left is to record it.
 */
export const QUIT_LIMIT_MS = 900;
/** When a session of ours is killed, which gets that limit for its own end first. */
export const QUIT_SESSION_MS = 1200;
/**
 * When a process that the user quit by a key exits, whatever Pi still waits
 * for: beyond every limit above, and beyond the second Pi may take to drain
 * the terminal's input before it restores it.
 */
export const QUIT_EXIT_MS = 2500;
/** How long a lock that another process holds is waited for while quitting. */
export const QUIT_LOCK_MS = 100;

interface Group {
  pid: number;
  /** A session of ours: it gets `QUIT_SESSION_MS`. */
  lasting: boolean;
  /** Listed while the process quit: what ends something in order started it. */
  late: boolean;
  /** Whether a limit of the quit signalled it. */
  swept: boolean;
}

/** A command Pi ran for the user in a shell. */
interface Command {
  command: string;
  /** When it was noted, right before Pi started it. */
  at: number;
  /** Whether it is known to have ended. */
  over: () => boolean;
}

/** A process that descended from a listed group when it was looked at. */
interface Descendant extends Listed {
  lasting: boolean;
  late: boolean;
}

interface Quit {
  shape: 3;
  groups: Set<Group>;
  /** What says which shells an agent started; none in a load from before. */
  shells?: Set<() => Started[]>;
  /** Children that lead no group, by what ends each. */
  children: Set<() => void>;
  /** What descended from a listed group since the quit began, by `identity`. */
  below: Map<string, Descendant>;
  listeners: Set<() => void>;
  /** When the quit began; undefined until then. */
  began: number | undefined;
  /** The limits that run since then. */
  timers: ReturnType<typeof setTimeout>[];
  /** Whether the exit of this process is listened for. */
  hooked: boolean;
  /** Whether a client that ends this process when it likes runs it. */
  served: boolean;
  /** Whether the user quit by a key: nothing takes that back. */
  final: boolean;
  /** The last commands Pi ran for the user in a shell. */
  commands: Command[];
}

/** The shape is in the key: another load's state of another shape stays its own. */
const QUIT_KEY = Symbol.for("orca.pi/quit/3");

function state(): Quit {
  const holder = globalThis as Record<symbol, unknown>;
  const existing = holder[QUIT_KEY] as Quit | undefined;
  if (existing?.shape === 3) return existing;
  const fresh: Quit = {
    shape: 3,
    groups: new Set(),
    children: new Set(),
    below: new Map(),
    listeners: new Set(),
    began: undefined,
    timers: [],
    hooked: false,
    served: false,
    final: false,
    commands: [],
  };
  holder[QUIT_KEY] = fresh;
  return fresh;
}

/**
 * What tells a process from any other, a later one of its pid included. Not
 * its group, which it may leave.
 */
const identity = ({ pid, born }: Listed): string => `${pid}:${born}`;

/**
 * Looks at every process once and notes what descends from a listed group.
 * Returns the listing, or undefined when the system did not give one in time.
 */
function look(quit: Quit): Listed[] | undefined {
  const shells = [...(quit.shells ?? [])].flatMap((started) => started());
  if (quit.groups.size === 0 && quit.below.size === 0 && shells.length === 0)
    return [];
  const listed = listProcessesNow();
  if (!listed) return undefined;
  // Their own shell is gone: only its group says whose they are.
  for (const process of startedBy(listed, shells))
    if (!quit.below.has(identity(process)))
      quit.below.set(identity(process), {
        ...process,
        lasting: false,
        late: false,
      });
  const there = new Map(listed.map((process) => [identity(process), process]));
  // What was noted and is still there may have started more since, though
  // its own parent is gone, and may be in another group by now.
  for (const [key, noted] of quit.below) {
    const now = there.get(key);
    if (now) quit.below.set(key, { ...noted, ...now });
  }
  const roots = [
    ...quit.groups,
    ...[...quit.below.entries()].flatMap(([key, noted]) =>
      there.has(key) ? [noted] : [],
    ),
  ];
  try {
    const below = family(listed);
    // Each process once, under the first root it descends from.
    const seen = new Set<number>();
    for (const { pid, lasting, late } of roots)
      for (const process of below([pid])) {
        if (seen.has(process.pid)) continue;
        seen.add(process.pid);
        const key = identity(process);
        if (!quit.below.has(key))
          quit.below.set(key, { ...process, lasting, late });
      }
  } catch {
    // A listing without this process tells nothing about its children.
    return undefined;
  }
  return listed;
}

/**
 * Signals the listed groups that `which` picks. A KILL takes the groups of
 * their descendants too, also of one whose parent is gone since it was noted:
 * only while the very process that was noted is still there, since the id of
 * a group that ended may be another's.
 */
function sweep(
  signal: "SIGTERM" | "SIGKILL",
  which: (group: { lasting: boolean; late: boolean }) => boolean,
): void {
  const quit = state();
  const listed = look(quit);
  const picked = [...quit.groups].filter(which);
  for (const group of picked) group.swept = true;
  const targets = new Set(picked.map(({ pid }) => pid));
  if (listed) {
    const there = new Set(listed.map(identity));
    const own = listed.find(({ pid }) => pid === process.pid)?.group;
    for (const [key, process] of quit.below) {
      // Noted no longer once it is gone or killed: its id may be another's.
      if (!there.has(key)) quit.below.delete(key);
      else if (signal === "SIGKILL" && which(process)) {
        // Never the group of this process, should one have joined it.
        if (process.group !== own) targets.add(process.group);
        quit.below.delete(key);
      }
    }
  }
  for (const pid of targets) signalGroup(pid, signal);
}

/** How many of the user's commands are remembered: no more run at once. */
const COMMANDS = 32;

/**
 * Notes a command that Pi is about to run for the user in a shell (`!`), so
 * that a quit ends it too. Pi starts it as a child that leads a group and
 * ends it itself as it shuts down, which a quit that a tool holds back never
 * comes to; Pi lets nobody ask what it runs. So the quit looks for it: a
 * child of this very process that leads its group, began no earlier than the
 * command was noted, and is a shell that was handed that command, or what
 * such a shell became when all it had to do was to run it. `over` says
 * whether the command is known to have ended: nothing is looked for then.
 * Nothing else is taken for one, whatever else started it.
 */
export function ownCommand(command: string, over: () => boolean): void {
  const quit = state();
  hook(quit);
  quit.commands.push({ command, at: Date.now(), over });
  if (quit.commands.length > COMMANDS) quit.commands.shift();
}

/** `text` with every run of blanks as one. */
const words = (text: string): string => text.trim().split(/\s+/).join(" ");

/**
 * Whether a process with this command line is the shell that was handed
 * `command`: with something before it, as a prefix setting puts, or not. A
 * shell that has only one program to run becomes it, so the line of such a
 * command is the command itself, or what comes after the variables it set
 * first, or an `exec`. No other end of it will do: `ssh host server` is no
 * local `server`.
 */
function runs(line: string, command: string): boolean {
  if (line.endsWith(` -c ${command}`)) return true;
  if (line.includes(" -c ") && line.endsWith(`\n${command}`)) return true;
  const [said, asked] = [words(line), words(command)];
  if (said === "" || !asked.endsWith(said)) return false;
  return /^(?:[A-Za-z_]\w*=[^\s;&|()<>`]* )*(?:exec )?$/.test(
    asked.slice(0, -said.length),
  );
}

/** The whole command line of process `pid`, or undefined when it is not said. */
function commandLine(pid: number): string | undefined {
  try {
    // There `ps` writes a line break as a blank: the system itself is asked.
    if (process.platform === "linux")
      return readFileSync(`/proc/${pid}/cmdline`, "utf8")
        .replace(/\0$/, "")
        .replaceAll("\0", " ");
    return (
      execFileSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 500,
        killSignal: "SIGKILL",
      })
        .trimEnd()
        // The system writes a line break, and its like, as a number.
        .replace(/\\([0-3][0-7]{2})/g, (_, code: string) =>
          String.fromCharCode(Number.parseInt(code, 8)),
        )
    );
  } catch {
    return undefined;
  }
}

/**
 * How much earlier than it did a process may be said to have begun. The system
 * says it to the second, and Linux counts from a start of its own that it
 * knows to the second too.
 */
const BORN_SLACK_MS = process.platform === "linux" ? 3000 : 1000;

/** Kills the groups of the user's shell commands that still run. */
function endCommands(quit: Quit): void {
  if (process.platform === "win32") return;
  const running = quit.commands.filter(({ over }) => {
    try {
      return !over();
    } catch {
      // Nobody says: it may run.
      return true;
    }
  });
  if (running.length === 0) return;
  const listed = listProcessesNow();
  if (!listed) return;
  for (const { pid, parent, group, born } of listed) {
    if (parent !== process.pid || group !== pid) continue;
    const began = Date.parse(born);
    if (Number.isNaN(began)) continue;
    const since = running.filter(({ at }) => at < began + BORN_SLACK_MS);
    if (since.length === 0) continue;
    const line = commandLine(pid);
    if (line !== undefined && since.some(({ command }) => runs(line, command)))
      signalGroup(pid, "SIGKILL");
  }
}

/** What the exit of this process does, whatever led to it. */
function atExit(): void {
  const quit = state();
  for (const end of quit.children) {
    try {
      end();
    } catch {
      // Gone already.
    }
  }
  try {
    sweep("SIGKILL", () => true);
  } catch {
    // Nothing more can be done from here.
  }
  try {
    // Once more: Pi may have started one since the quit began.
    endCommands(quit);
  } catch {
    // Nothing more can be done from here.
  }
}

function hook(quit: Quit): void {
  if (quit.hooked) return;
  quit.hooked = true;
  process.on("exit", atExit);
}

/**
 * Lists the group that the child `pid` leads as one of this process, until
 * what it returns is called: when the child exited, at the latest. Only for a
 * child that was spawned detached, by its spawner: the id of anything else
 * may be the group of a stranger, and so may that of a child that exited.
 * `swept` of what it returns says whether a limit of the quit signalled the
 * group: what it put out is cut off then, and no answer.
 */
export function ownGroup(
  pid: number | undefined,
  lasting = false,
): (() => void) & { swept(): boolean } {
  if (pid === undefined || process.platform === "win32")
    return Object.assign(() => {}, { swept: () => false });
  const quit = state();
  hook(quit);
  const group: Group = {
    pid,
    lasting,
    late: quit.began !== undefined,
    swept: false,
  };
  quit.groups.add(group);
  return Object.assign(
    () => {
      quit.groups.delete(group);
    },
    { swept: () => group.swept },
  );
}

/**
 * Has whatever runs in the groups of the shells that `started` tells of end
 * as this process quits, until what it returns is called.
 */
export function ownStarted(started: () => Started[]): () => void {
  const quit = state();
  hook(quit);
  quit.shells ??= new Set();
  quit.shells.add(started);
  return () => {
    quit.shells?.delete(started);
  };
}

/**
 * Has `child`, one that leads no group of its own, killed as this process
 * exits, until it exited itself: for a command outside every scope.
 */
export function ownChild(
  child: Pick<ChildProcess, "kill" | "once" | "exitCode" | "signalCode">,
): void {
  const quit = state();
  hook(quit);
  const end = () => {
    // Its pid is its own for as long as nobody has waited for it.
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  };
  quit.children.add(end);
  const gone = () => quit.children.delete(end);
  child.once("exit", gone);
  child.once("error", gone);
}

/**
 * Has `listener` called as the quit begins, before any group is signalled, to
 * stop what it runs in order. It is called once, synchronously, and what it
 * throws is dropped. Returns what takes it away again.
 */
export function onQuit(listener: () => void): () => void {
  const quit = state();
  quit.listeners.add(listener);
  return () => {
    quit.listeners.delete(listener);
  };
}

/** Whether this process is quitting. */
export const quitting = (): boolean => state().began !== undefined;

function after(ms: number, act: () => void): void {
  const timer = setTimeout(act, ms);
  // Never what keeps the process: it ends when Pi says so.
  timer.unref?.();
  state().timers.push(timer);
}

/**
 * The process quits now. The first call tells the listeners and sets the
 * limits running; every later one does nothing more than `exit` asks for.
 *
 * With `exit` the process ends by itself `QUIT_EXIT_MS` from now, with status
 * 0, should Pi not have ended it by then: only for a quit that the user asked
 * for in a terminal, where Pi's screen is closed by then or closes with the
 * exit. Never for what an embedding program may outlive.
 *
 * `abort` cuts the turn off, and is called before any listener: a tool that
 * is stopped knows by then that it was cut off, and records no failure. It
 * is called after the processes were looked at, since it ends some.
 */
export function beginQuit(
  options: { exit?: boolean; abort?: () => void } = {},
): void {
  const quit = state();
  if (options.exit) {
    quit.final = true;
    after(QUIT_EXIT_MS, () => process.exit(0));
  }
  if (quit.began !== undefined) {
    options.abort?.();
    return;
  }
  // Before anything is stopped: what a parent leaves behind as it is killed
  // is found by its parent no more.
  look(quit);
  quit.began = Date.now();
  try {
    options.abort?.();
  } catch {
    // Pi ends the turn itself as it goes.
  }
  try {
    endCommands(quit);
  } catch {
    // Pi ends them itself where it comes to that.
  }
  for (const listener of [...quit.listeners]) {
    try {
      listener();
    } catch {
      // What one could not stop in order is ended by the limits.
    }
  }
  // What an end in order starts from here on, a git command that takes a
  // scratch worktree away, is left to it: the exit ends that too.
  after(QUIT_TERM_MS, () => sweep("SIGTERM", (g) => !g.lasting && !g.late));
  after(QUIT_KILL_MS, () => sweep("SIGKILL", (g) => !g.lasting && !g.late));
  after(QUIT_SESSION_MS, () => sweep("SIGKILL", (g) => g.lasting && !g.late));
}

/**
 * This process is run by a client that ends it when it likes, as a hub ends
 * an objective's session that the user closes: its end is no quit, and what
 * it runs gets the time an ordinary stop has. Its client is who quits, and
 * who kills what is left of it then. For good: a process does not change
 * whom it serves.
 */
export function servesClient(): void {
  state().served = true;
}

/**
 * Called by whoever waits for something at `session_shutdown`, with its
 * reason: a `quit` is the first that is heard of one by a signal or by Pi's
 * own command, and begins it, but in a process that serves a client.
 */
export function quitAtShutdown(reason: string): void {
  if (reason === "quit" && !state().served) beginQuit();
}

/**
 * The process did not quit after all: a session starts in it. So it is for a
 * program that embeds Pi, ends one and goes on, and for a test file, which
 * ends many. The limits stop running and what was noted is forgotten; what is
 * listed stays, and so do the listeners, which each session sets for itself.
 * Not after a quit by a key, which ends the process whatever starts in it.
 */
export function quitOver(): void {
  const quit = state();
  // A session that Pi still started as the user quit changes nothing.
  if (quit.final) return;
  if (quit.began === undefined && quit.timers.length === 0) return;
  for (const timer of quit.timers.splice(0)) clearTimeout(timer);
  quit.began = undefined;
  quit.below.clear();
  for (const group of quit.groups) group.late = false;
}

/**
 * Waits for `work`, and while the process quits only until `ms` after the quit
 * began: it resolves then with undefined, and `work` goes on for as long as
 * the process does. A rejection that comes in time is the caller's.
 */
export function quitWait<T>(
  work: Promise<T>,
  ms = QUIT_LIMIT_MS,
): Promise<T | undefined> {
  const { began } = state();
  if (began === undefined) return work;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => resolve(undefined),
      Math.max(0, began + ms - Date.now()),
    );
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
