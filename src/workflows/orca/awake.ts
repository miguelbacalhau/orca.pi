import { type ChildProcess, spawn } from "node:child_process";
import { ownChild } from "../../core/execution/api.ts";
import { LONGEST_PAUSE_MS, type Pause } from "./outage.ts";

/** macOS's own tool for it, which ships with the system. */
const CAFFEINATE = "/usr/bin/caffeinate";

/** What `Awake` needs of the process it runs in, so a test can stand in for it. */
export interface AwakeDeps {
  /** Node's name of the system: only `darwin` has the tool. */
  platform: string;
  pid: number;
  /** Starts the process that keeps the machine awake. */
  spawn(
    command: string,
    args: string[],
  ): Pick<ChildProcess, "kill" | "once" | "unref">;
}

const OWN: AwakeDeps = {
  platform: process.platform,
  pid: process.pid,
  spawn: (command, args) => {
    const child = spawn(command, args, { stdio: "ignore" });
    // It ends by itself once Pi is gone, unless it hangs.
    ownChild(child);
    return child;
  },
};

/**
 * Keeps the machine from falling asleep while a build works. On macOS that is
 * one `caffeinate -i -w <pid>` for as long as anybody holds it: no idle sleep,
 * and it ends by itself should this process die without letting go. A closed
 * lid still sleeps, and so does every other system, where this does nothing.
 *
 * Nothing of a build depends on it: a machine that sleeps anyway takes the
 * time, and the build goes on when it wakes.
 */
export class Awake {
  private holds = 0;
  private child: ReturnType<AwakeDeps["spawn"]> | undefined;

  constructor(private readonly deps: AwakeDeps = OWN) {}

  /** Keeps it awake until what it returns is called, which counts once. */
  hold(): () => void {
    this.holds++;
    this.settle();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.holds--;
      this.settle();
    };
  }

  /**
   * Runs `wait` without the hold of whoever waits: a build that can do nothing
   * for a long while lets the machine sleep, unless another one works.
   */
  async rest<T>(wait: () => Promise<T>): Promise<T> {
    // Whoever holds nothing has nothing to let go of.
    if (this.holds === 0) return wait();
    this.holds--;
    this.settle();
    try {
      return await wait();
    } finally {
      this.holds++;
      this.settle();
    }
  }

  /** Has the process run exactly while somebody holds. */
  private settle(): void {
    if (this.holds > 0 === (this.child !== undefined)) return;
    if (this.child) {
      const { child } = this;
      this.child = undefined;
      try {
        child.kill();
      } catch {
        // Gone already.
      }
      return;
    }
    if (this.deps.platform !== "darwin") return;
    try {
      const child = this.deps.spawn(CAFFEINATE, [
        "-i",
        "-w",
        String(this.deps.pid),
      ]);
      this.child = child;
      // One that could not start, or that somebody ended, is started again
      // with the next hold: until then the machine sleeps as it would.
      const gone = () => {
        if (this.child === child) this.child = undefined;
      };
      child.once("error", gone);
      child.once("exit", gone);
      // It never keeps Pi from ending.
      child.unref();
    } catch {
      // Without it the build runs as before.
    }
  }
}

/**
 * The one of this process, which every build of it holds. `ORCA_AWAKE=0` in
 * the environment turns it off, for whoever wants the machine to sleep as it
 * is set to, and for the tests.
 */
export const awake = new Awake(
  process.env.ORCA_AWAKE === "0" ? { ...OWN, platform: "off" } : OWN,
);

/**
 * `pause`, with the machine free to sleep through a wait as long as an outage's
 * get once it lasts (`LONGEST_PAUSE_MS`): it wakes to a pause that is over, and
 * the provider is asked again. Shorter ones are waited out awake, so a build
 * that nobody watches gets over a provider that is gone for some minutes.
 */
export const restful =
  (pause: Pause, keeper: Awake): Pause =>
  (ms, signal) =>
    ms < LONGEST_PAUSE_MS
      ? pause(ms, signal)
      : keeper.rest(() => pause(ms, signal));
