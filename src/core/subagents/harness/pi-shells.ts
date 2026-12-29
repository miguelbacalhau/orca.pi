import type { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import * as fs from "node:fs";

/** Tells a pi child where the shells it starts are written down. */
export const SHELLS_VARIABLE = "ORCA_AGENT_SHELLS";

/**
 * The extension that a pi child loads (`-e`) whose shells somebody ends
 * (`agentShells`): whatever it starts is written down there. It registers
 * nothing with pi.
 */
export default function notedShells(): void {
  const shells = process.env[SHELLS_VARIABLE];
  if (shells === undefined) return;
  // Its own agents are none of this one's.
  delete process.env[SHELLS_VARIABLE];
  subscribe("child_process", (message) => {
    const { process: child } = message as { process: ChildProcess };
    // Told of as it is made: it has its pid once it is started.
    process.nextTick(() => {
      if (child.pid === undefined) return;
      const row = `${child.pid} ${Math.floor(Date.now() / 1000)}\n`;
      try {
        fs.appendFileSync(shells, row);
      } catch {
        // The session took the file away: it is done with this agent.
      }
    });
  });
}
