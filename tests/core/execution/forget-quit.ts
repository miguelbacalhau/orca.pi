import { quitOver } from "../../../src/core/execution/quit.ts";

/**
 * Has the process quit no more, nobody listen for its quit, and no client run
 * it: what a session's start does (`quitOver`), and more, for a test that
 * starts none. `tests/setup-hooks.ts` calls it after every test: one that
 * pressed a key that quits has set the limit running after which the process
 * exits, and nothing else takes that back. What is listed as the process's own
 * stays. Not a test file.
 */
export function forgetQuit(): void {
  const state = (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/quit/3")
  ] as
    | {
        listeners: Set<unknown>;
        served: boolean;
        final: boolean;
        commands: unknown[];
      }
    | undefined;
  if (state) state.final = false;
  quitOver();
  if (!state) return;
  state.listeners.clear();
  state.served = false;
  state.commands.length = 0;
}
