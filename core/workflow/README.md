Typed sequential phases and gates remain available. `wf.step` and `p.step` add
checkpointed operations with stable IDs independent of display titles and call
order. Distinct IDs can run concurrently; one ID cannot run twice concurrently.

```ts
const value = await wf.step({
  id: "W1/implement",
  version: 1,
  input: Type.String(),
  output: Type.String(),
  metadata: Type.Object({ operationId: Type.String() }),
  recovery: { kind: "reuse" },
}, input, async (step, input) => {
  step.intent({ operationId }); // durable before the effect
  const result = await step.exec("command", [input], { cwd });
  return result.stdout;
});
```

Inputs, results, and metadata must be lossless JSON and conform to their schemas.
A changed input or version for an existing ID is an error. `reuse` opts into reuse
of a completed result; it does not authorize retrying an interrupted attempt.
For external resources, use `recovery: { kind: "reconcile", reconcile(...) }`.
Reconciliation receives the validated input and persisted attempt, including its
metadata, even for previously completed work. It returns `completed` with a
validated value, `restart`, or `manual`. There is no implicit retry loop; a restart
requires remaining capacity under the caller's `maxAttempts` (default one).
Without a recovery contract, existing attempts require manual recovery.

Pass `previousJournal` to `runWorkflow` to resume. The first journal identifies a
lineage directory; all successors retain that identity and inherited evidence.
Ownership is acquired before loading the authoritative checkpoint journal shared
by the lineage. Resuming an older journal still sees the latest lineage evidence.
Journals predating lineage support cannot be resumed. `journalCheckpointStore`
implements the `CheckpointStore` interface; custom stores must provide synchronous
crash-durable writes and be accessed under equivalent lineage ownership.

The adapter fsyncs records and their directory. Malformed complete lines fail;
a partial final append is retained in `.truncated`, then removed from the writable
ledger before continuation. Every persisted record is structurally validated;
step-specific schemas are checked when that step is requested. Recovery metadata
from failed, cancelled, or interrupted work is retained. Caller storage choices
must preserve the lineage directory across resumptions.

`kill()` and `wait()` still report cancellation immediately. Await `drain()` before
resuming or considering owned work stopped. `wf.pi.exec`, `p.pi.exec`, and step
`exec` use the owned POSIX process runner; use their signals in scheduler callbacks.
These exec methods return stdout/stderr/code/killed like Pi's exec API. Never use
unmanaged child processes or detach arbitrary effects from callbacks. Scope closure
blocks later phases, gates, steps, and spawns. The execution module documents the
conservative manual-recovery policy after a process crash.
