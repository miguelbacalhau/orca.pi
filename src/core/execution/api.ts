/**
 * Execution scopes, durable ownership, and POSIX subprocess registration.
 * Shared by workflows and integration; registers nothing with Pi.
 *
 * `ExecutionScope.run(id, callback)` owns a callback until it settles;
 * `fork()` nests a lifetime, `close()` rejects new work, `cancel()` requests
 * cancellation, and `drain()` waits for callbacks, children, and descendant
 * scopes. Callbacks must cooperate with their signal and must not detach work
 * from their returned promise. A drain has no timeout: a timeout cannot prove
 * quiescence.
 *
 * `scopedExec(scope)` launches a detached process group through a shell gate:
 * the child runs its command only after its identity has been fsynced into the
 * owner record, so EOF at the gate (including an owner crash mid-registration)
 * executes nothing. Cancellation terminates the group and drain checks that it
 * is gone. Children must not daemonize, escape their group, or start remote
 * work without a separate recovery contract.
 *
 * `acquireOwnership(path)` is an exclusive mkdir on a local filesystem that
 * records a random owner token, host, PID, and child identities. It never
 * takes over an existing directory: an absent PID, a terminal record, elapsed
 * time, or a reused PID is not proof of safety, so a crash, an uncertain
 * identity, or a surviving child requires manual recovery (`ManualRecovery`).
 * Release only after drain succeeds; a failed drain retains ownership. These
 * locks coordinate cooperative Orca callers and are not OS-level exclusion, a
 * distributed lease, or a network-filesystem protocol.
 */
export {
  durableAppend,
  durableDirectory,
  readDurableLines,
  syncDirectory,
} from "./durable.ts";
export type {
  LegacyOwner,
  OwnerRecord,
  Ownership,
  Probe,
  Verdict,
} from "./ownership.ts";
export {
  acquireOwnership,
  BEAT_MS,
  describeLegacy,
  lockArtifact,
  OwnershipUnavailable,
  probeOwnership,
  STALE_MS,
  takeOverLegacy,
} from "./ownership.ts";
export {
  assertProcessGroupStopped,
  gatedCommand,
  scopedExec,
  signalGroup,
} from "./process.ts";
export { ManualRecovery } from "./recovery.ts";
export type { OwnedChild } from "./scope.ts";
export { ExecutionScope } from "./scope.ts";
