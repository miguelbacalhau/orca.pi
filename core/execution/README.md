Execution scopes, durable ownership, and POSIX subprocess registration. Import
through `api.ts`. This module registers nothing with Pi.

`ExecutionScope.run(id, callback)` owns a callback until it settles. `fork()`
creates a nested lifetime, `close()` rejects new work, and `cancel()` requests
cancellation. `drain()` waits for callbacks, children, and descendant scopes. An
arbitrary callback must cooperate with its signal and must not detach work from
its returned promise. A drain has no timeout: a timeout cannot prove quiescence.

`scopedExec(scope)` launches a detached process group through a shell gate. The
child can execute its command only after its identity has been fsynced into the
owner record. EOF at the gate executes nothing, including when the owner crashes
during registration. Cancellation terminates the group; drain checks that it is
gone. Workflow-scoped subagents use the same handshake. Children must not daemonize,
escape their group, or start remote work without a separate recovery contract.
Unmanaged external callbacks need such a contract or manual recovery.

`acquireOwnership(path)` uses an exclusive mkdir on a local filesystem. All
resumptions must resolve the same canonical directory. It records a random owner
token, host, PID, and child identities. It never takes over an existing directory:
an absent PID, terminal record, elapsed time, or reused PID is not proof of safety.
A process crash, uncertain identity, or surviving child therefore requires manual
recovery. Before removing a stale owner directory, an operator must stop the old
owner and all descendants, establish that none can resume effects, and retain the
checkpoint/publication evidence for reconciliation. Do not delete the lineage or
integration evidence to bypass ownership.

Release only after drain succeeds. A failed drain retains ownership. These locks
coordinate cooperative Orca callers; they are not OS-level exclusion of arbitrary
external programs, a distributed lease, or a network-filesystem protocol.
