import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireOwnership, ManualRecovery } from "../execution/api.ts";

function accessPath(commonDir: string, ref: string): string {
  return path.join(
    commonDir,
    "orca-checkouts",
    createHash("sha256").update(ref).digest("hex"),
  );
}
/** Coordinates Orca checkouts and long-lived unoccupied publication targets. */
export function reserveUnoccupiedTarget(commonDir: string, ref: string) {
  return acquireOwnership(accessPath(commonDir, ref));
}
/** Whether `ref`'s reservation exists: a checkout or publication may still be using it. */
export function targetReserved(commonDir: string, ref: string): boolean {
  return fs.existsSync(accessPath(commonDir, ref));
}
export function assertCheckoutAllowed(commonDir: string, ref: string): void {
  if (fs.existsSync(accessPath(commonDir, ref)))
    throw new ManualRecovery(
      `branch ${ref} is reserved for unoccupied publication; wait for its owner to drain`,
    );
}
