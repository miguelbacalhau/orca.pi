`integrate(options)` prepares, verifies, and conditionally publishes a merge.
Import from `api.ts`; the module registers no Pi commands and does not use the
session worktree store. The interactive `mergeWorktree` primitive is unchanged.

Provide a stable `operationId`, repository `cwd`, full `targetRef`, source commit
(or initially a ref), versioned checks with JSON inputs, and an `IntegrationStore`.
`fileIntegrationStore(path)` is an fsynced append journal. A workflow may implement
the same contract using validated step intent metadata. The store is mandatory
outside workflows too. Resume using the same operation, immutable source, check
identities/inputs, and store; mutable source refs that moved are rejected.

Only **unoccupied branch refs** are enabled. `targetAccess: "exclusive-unoccupied"`
is the caller's assertion that external checkout/branch switches and worktree
registration are excluded during publication. Checked-out and symbolic target refs
are refused before mutation, regardless of cleanliness. No checkout reset or forced
removal occurs. Supporting checked-out targets later requires a tested protocol
covering Git ref/index locks, checkout updates, and partially updated checkout
recovery; an Orca lock alone cannot protect arbitrary filesystem writes.

Preparation creates a detached candidate, merges the immutable source, and retains
its commit under `refs/orca/integration/<operationId>`. Checks run there with an
owned `exec` and cancellation signal. Checks must return only after their own work
stops and must not modify the candidate. The commit, index tree, tracked files,
untracked files, and operation markers are checked before publication. A persisted
digest of tracked bytes and file modes also detects changes hidden by index flags.
Gitlink/submodule candidates are not supported by this initial verifier. Conflicts
and failed checks leave the target untouched and preserve the candidate for inspection.

The prepared record includes repository, source, original target, candidate commit
and tree, check identities/versions/inputs/results, and recovery paths. Publication
locks are keyed by canonical Git common directory and full target ref. Under the
lock, durable intent precedes Git's expected-value `update-ref`. Competing direct
ref writes are handled by compare-and-swap, including movement after the last read.
A mismatch returns `stale-target`; retrying needs a newly prepared operation.

After an exception, fully drained work releases locks and can be reconciled. An
intent with target at the expected commit can continue using the retained checked
candidate. Target at the candidate reconstructs the receipt without repeating
merge/checks. A different target after intent, changed candidate, incomplete
preparation, or ambiguous evidence requires manual recovery. A process crash leaves
its ownership directories in place: no automatic PID-based takeover occurs. See
`core/execution/README.md` for the quiescence requirement before operator recovery.
Never discard unresolved intent or candidate refs to get around a recovery error.

Success contains a receipt and a separate cleanup outcome. Cleanup never removes a
dirty candidate forcibly. Receipt persistence failure after CAS is recoverable;
a missing receipt is not evidence that publication failed. A previously published
commit is never rolled back or automatically republished after external movement.

Persistence adapters must not acknowledge writes until records and their namespace
are durable. File adapters assume a local filesystem honoring fsync. Git operations enable `core.fsync=all` and `core.fsyncMethod=fsync` so retained
objects and refs participate in the durability boundary. The protocol tests process
interruption, including SIGKILL; it assumes Git supports those options and the local
filesystem honors flushes, and does not claim protection against filesystem corruption. `onProgress` is a fault-injection hook at
prepared, intent, before-CAS, after-CAS, and receipt boundaries.
