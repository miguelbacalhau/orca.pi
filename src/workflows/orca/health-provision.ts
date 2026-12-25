import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { Exec } from "../../core/execution/api.ts";
import { plainText } from "../../core/layout/api.ts";
import {
  type Provisioning,
  setupFile,
  setupStatus,
} from "../../core/provision/api.ts";
import { healthDir, noteHealth } from "./health-store.ts";
import type { Repository } from "./store.ts";

/**
 * Orca's own signal for a setup that looks current and fails all the same:
 * `.orca/setup` carries its provenance, matches the repository by its drift
 * check, and yet failed or ran out of time where a worktree was really
 * provisioned. Whether the script is at fault or, say, the network was
 * down is the validator's to find out; this only files what happened.
 */

/** The end of what a script printed, without what a terminal would obey. */
const tail = (text: string, limit: number): string => {
  const trimmed = plainText(text).trim();
  return trimmed.length > limit ? `…${trimmed.slice(-limit)}` : trimmed;
};

/**
 * Files the signal when `result` is such a failure, and returns `result`
 * as it came. It never throws and files nothing for a script that is
 * absent, unstamped or drifted: those are live issues already. A repeat of
 * the same script's failure only raises the signal's count.
 */
export async function noteSetupFailure(
  exec: Exec,
  repo: Repository,
  result: Provisioning,
  at: { cwd: string; objective?: string; phase?: string },
): Promise<Provisioning> {
  const { setup } = result;
  if (
    (setup.outcome !== "failed" && setup.outcome !== "timeout") ||
    setup.stamped !== true
  )
    return result;
  try {
    // The script that ran, as nearly as can be known: read right after it.
    const script = fs.readFileSync(setupFile(repo.root), "utf8");
    if ((await setupStatus(exec, repo.root)).state !== "current") return result;
    const how =
      setup.outcome === "timeout"
        ? `ran out of time after ${setup.seconds ?? "?"} s`
        : `failed with rc ${setup.rc ?? "?"}`;
    noteHealth(healthDir(repo.storage), {
      from: { kind: "orca", stage: "provision" },
      ...(at.objective ? { objective: at.objective } : {}),
      ...(at.phase ? { phase: at.phase } : {}),
      key: `setup-failed:${createHash("sha256").update(script).digest("hex").slice(0, 16)}`,
      what: `.orca/setup is current by its drift check and ${how} in a worktree that was provisioned (${result.arrival}). The end of its output: ${tail(setup.tail, 1200) || "(none)"}`,
      where: `bash .orca/setup in ${at.cwd}`,
    });
  } catch {
    // Provisioning is advisory, and so is what is noted of it.
  }
  return result;
}
