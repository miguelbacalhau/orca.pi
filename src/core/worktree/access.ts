import { createHash } from "node:crypto";
import * as path from "node:path";
import {
  acquireOwnership,
  OwnershipUnavailable,
  probeOwnership,
} from "../execution/api.ts";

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
/**
 * Whether `ref`'s reservation is held or left by an older build: a checkout
 * or publication may still be using it. A stale reservation is not.
 */
export function targetReserved(commonDir: string, ref: string): boolean {
  const { verdict } = probeOwnership(accessPath(commonDir, ref));
  return verdict === "held" || verdict === "legacy";
}
export function assertCheckoutAllowed(commonDir: string, ref: string): void {
  const directory = accessPath(commonDir, ref);
  const probe = probeOwnership(directory);
  if (probe.verdict === "held" || probe.verdict === "legacy")
    throw new OwnershipUnavailable(
      directory,
      probe,
      probe.verdict === "legacy"
        ? `branch ${ref} is reserved by a lock an older Orca build left: remove ${directory} once no Pi of that build runs`
        : `branch ${ref} is reserved for unoccupied publication; wait for its owner to drain`,
    );
}
