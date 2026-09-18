/**
 * `runGraph` validates unique IDs, dependencies, and cycles before calling any
 * node, then runs the graph completion-driven with bounded concurrency: a node
 * starts as soon as its prerequisites finish, and input order breaks ties
 * among ready nodes. The result maps every node, in input order, to
 * `succeeded`, `failed`, `blocked` (a prerequisite failed), or `cancelled`.
 * Failures block their dependents while independent branches continue;
 * `failFast` and caller cancellation stop dispatch, signal active callbacks,
 * and wait for them to settle. Callbacks must cooperate with the supplied
 * signal. Persistence, retries, Git locks, and replanning belong to callers.
 */
export interface GraphNode {
  readonly id: string;
  readonly dependencies?: readonly string[];
}
export type NodeOutcome<R> =
  | { status: "succeeded"; value: R }
  | { status: "failed"; error: unknown }
  | { status: "blocked"; dependencies: string[] }
  | { status: "cancelled" };
export type GraphEvent<R> =
  | { type: "started"; id: string }
  | { type: "settled"; id: string; outcome: NodeOutcome<R> };
export interface GraphOptions<N extends GraphNode, R> {
  nodes: readonly N[];
  concurrency?: number;
  failFast?: boolean;
  signal?: AbortSignal;
  run(node: N, context: { signal: AbortSignal }): Promise<R>;
  /** Observer errors cancel dispatch, drain callbacks, then reject the graph. */
  onEvent?(event: GraphEvent<R>): void;
}

export async function runGraph<N extends GraphNode, R>(
  options: GraphOptions<N, R>,
): Promise<ReadonlyMap<string, NodeOutcome<R>>> {
  const concurrency = options.concurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error("graph concurrency must be a positive integer");
  const nodes = options.nodes.map((node) =>
    Object.freeze({
      ...node,
      dependencies: Object.freeze([...(node.dependencies ?? [])]),
    }),
  );
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (byId.size !== nodes.length || nodes.some((node) => !node.id))
    throw new Error("graph node IDs must be nonempty and unique");
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string): void {
    if (visiting.has(id)) throw new Error(`graph cycle at ${id}`);
    if (visited.has(id)) return;
    const node = byId.get(id);
    if (!node) throw new Error(`unknown dependency ${id}`);
    visiting.add(id);
    for (const dependency of node.dependencies) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  }
  for (const node of nodes) visit(node.id);
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const outcomes = new Map<string, NodeOutcome<R>>();
  const running = new Map<string, Promise<void>>();
  let observerError: unknown;
  let observerFailed = false;
  const emit = (event: GraphEvent<R>) => {
    if (observerFailed) return;
    try {
      options.onEvent?.(event);
    } catch (error) {
      observerError = error;
      observerFailed = true;
      controller.abort();
    }
  };
  const settle = (id: string, outcome: NodeOutcome<R>) => {
    outcomes.set(id, outcome);
    emit({ type: "settled", id, outcome });
  };
  while (outcomes.size < nodes.length) {
    let progressed = false;
    for (const node of nodes) {
      if (outcomes.has(node.id) || running.has(node.id)) continue;
      const blocked = node.dependencies.filter((id) => {
        const status = outcomes.get(id)?.status;
        return status !== undefined && status !== "succeeded";
      });
      if (blocked.length) {
        settle(node.id, { status: "blocked", dependencies: blocked });
        progressed = true;
        continue;
      }
      if (signal.aborted) {
        settle(node.id, { status: "cancelled" });
        progressed = true;
        continue;
      }
      if (
        running.size >= concurrency ||
        node.dependencies.some((id) => outcomes.get(id)?.status !== "succeeded")
      )
        continue;
      emit({ type: "started", id: node.id });
      if (signal.aborted) {
        settle(node.id, { status: "cancelled" });
        continue;
      }
      const task = Promise.resolve()
        .then(async () => {
          if (signal.aborted) {
            settle(node.id, { status: "cancelled" });
            return;
          }
          try {
            const value = await options.run(node as N, { signal });
            settle(
              node.id,
              signal.aborted
                ? { status: "cancelled" }
                : { status: "succeeded", value },
            );
          } catch (error) {
            settle(
              node.id,
              signal.aborted
                ? { status: "cancelled" }
                : { status: "failed", error },
            );
            if (options.failFast) controller.abort();
          }
        })
        .finally(() => {
          running.delete(node.id);
        });
      running.set(node.id, task);
      progressed = true;
    }
    if (running.size) await Promise.race(running.values());
    else if (!progressed && outcomes.size < nodes.length)
      throw new Error("graph stalled");
  }
  await Promise.all(running.values());
  if (observerFailed) throw observerError;
  return new Map(
    nodes.map((node) => [node.id, outcomes.get(node.id) as NodeOutcome<R>]),
  );
}
