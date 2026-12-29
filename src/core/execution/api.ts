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
 * the child runs its command only once registered with its scope, so EOF at
 * the gate (including an owner crash mid-registration) executes nothing.
 * After that, the gate's stdin is the owner's lifeline: when the owner dies,
 * its watchdog sends TERM to the group and KILL 5 s later, so every owned
 * child dies within 5 s of an owner that was killed; one that exits kills
 * them itself (`quit.ts`). The command reads /dev/null, or with
 * `gatedCommand(…, { duplex: true })` a protocol pipe on fd 4, while fd 0
 * stays the permit and lifeline. When the command exits, the owner kills
 * whatever it left in its group. Cancellation terminates the group and drain
 * checks that it is gone. Children must not daemonize, escape their group, or
 * start remote work without a separate recovery contract.
 *
 * `acquireOwnership(path)` installs a directory holding `owner.json` (token,
 * PID, start time, boot id, host) by renaming a complete temp directory into
 * place, and touches it every 2 s while held. A lock whose beat is 15 s old
 * and whose owner is gone (another boot, no such PID, or a PID with a
 * different start time) is stale: its owner died long enough ago that its
 * children are gone too, so the next acquirer takes it over and
 * `Ownership.reclaimed` names the previous owner (unless a racing acquirer
 * installs first, after the reclaim). A live owner on this host
 * is never taken over, whatever its beat says, and nothing is killed on the
 * strength of a recorded PID. A held lock, or one an older build left without
 * `owner.json`, throws `OwnershipUnavailable`; `holderOf(path)` says whose it is,
 * and how soon a dead owner's can be taken. Release only after drain succeeds;
 * a failed drain retains ownership until a later one succeeds or its process
 * exits. These locks
 * coordinate cooperative Orca callers on one host and are not OS-level
 * exclusion, a distributed lease, or a network-filesystem protocol.
 * `withLock(path, busy, act)` holds one for a brief synchronous `act`.
 *
 * `beginQuit()` says that the process ends now: `onQuit` listeners stop what
 * they run in order, `quitWait` bounds every wait for that, and each group
 * listed with `ownGroup`, as every gated child is, gets TERM and then KILL
 * within half a second, with the groups its descendants made, and KILL at the
 * exit whatever came before (`quit.ts`). `quitting()` shortens `withLock`'s
 * wait, and a process host starts nothing more. A session that starts says
 * with `quitOver()` that the process goes on after all.
 *
 * `withExecutionScope(scope, fn)` makes `scope` the ambient owner of
 * everything `fn` starts, through every `await`; `currentExecutionScope()`
 * reads it back, so a nested checkpoint or a subagent spawn registers with
 * the step that owns it without being handed the scope.
 *
 * `durableAppend` fsyncs one JSON line, cutting off a torn tail an earlier
 * crash left (kept in `<file>.torn-<utc>`); `readDurableLines` leaves such a
 * tail out.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Whatever runs a process for a library: `pi.exec` satisfies it
 * structurally, so production code hands over the `ExtensionAPI` itself and
 * tests hand over a stub. A library that takes an `Exec` never spawns a
 * process of its own, and never needs more of pi than this.
 */
export type Exec = Pick<ExtensionAPI, "exec">;

export { currentExecutionScope, withExecutionScope } from "./ambient.ts";
export { type CheckEvidence, executeCheck, shellWord } from "./checks.ts";
export {
  durableAppend,
  durableDirectory,
  readDurableLines,
  syncDirectory,
} from "./durable.ts";
export { descendantGroups, signalGroup } from "./groups.ts";
export type {
  Holder,
  OwnerRecord,
  Ownership,
  Probe,
  Verdict,
} from "./ownership.ts";
export {
  acquireOwnership,
  BEAT_MS,
  holderOf,
  lockArtifact,
  OwnershipUnavailable,
  probeOwnership,
  STALE_MS,
  withLock,
} from "./ownership.ts";
export {
  assertProcessGroupStopped,
  DUPLEX_STDIO,
  GATE_GRACE_MS,
  GATED_STDIO,
  GIT_TERM_MS,
  gatedCommand,
  groupDrain,
  ownedExec,
  scopedExec,
} from "./process.ts";
export {
  beginQuit,
  onQuit,
  ownChild,
  ownCommand,
  ownGroup,
  QUIT_EXIT_MS,
  QUIT_KILL_MS,
  QUIT_LIMIT_MS,
  QUIT_SESSION_MS,
  QUIT_TERM_MS,
  quitAtShutdown,
  quitOver,
  quitting,
  quitWait,
  servesClient,
} from "./quit.ts";
export { ManualRecovery } from "./recovery.ts";
export type { OwnedChild } from "./scope.ts";
export { ExecutionScope } from "./scope.ts";
export { agentShells, type Shells } from "./shells.ts";
