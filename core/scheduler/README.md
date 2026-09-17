`runGraph({ nodes, concurrency, signal, run, onEvent, failFast })` validates unique
IDs, dependencies and cycles before calling any node. The topology is copied and
frozen; input order breaks ties among ready nodes. Newly eligible nodes start when
a prerequisite finishes, without waiting for unrelated callbacks.

The returned map contains `succeeded`, `failed`, `blocked` or `cancelled` outcomes
for every node in input order. Failures block dependent chains while independent
branches continue. Optional fail-fast aborts dispatch and signals active callbacks.
Caller cancellation does the same; the graph waits for all started callbacks to
settle. Callbacks must cooperate with the supplied signal. Typed started/settled
events support UI consumers; an observer exception cancels and drains before the
graph rejects. Persistence, retry policy, Git locks and dynamic replanning belong
to callers and other primitives.
