import { randomUUID } from "node:crypto";

export interface OwnedChild {
  kill(): void;
  /** Must resolve only after exit, never merely after cancellation was requested. */
  drain(): Promise<void>;
}

export class ExecutionScope {
  /** Attributes spawns made inside this scope when no run encloses it. */
  readonly id = randomUUID();
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private closed = false;
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly children = new Set<OwnedChild>();
  private readonly scopes = new Set<ExecutionScope>();
  private readonly unlink?: () => void;

  constructor(signal?: AbortSignal) {
    this.signal = this.controller.signal;
    const cancel = () => this.cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    this.unlink = () => signal?.removeEventListener("abort", cancel);
    if (signal?.aborted) this.cancel();
  }

  assertOpen(): void {
    this.signal.throwIfAborted();
    if (this.closed) throw new Error("execution scope is closed");
  }

  fork(): ExecutionScope {
    this.assertOpen();
    const scope = new ExecutionScope(this.signal);
    this.scopes.add(scope);
    return scope;
  }

  async run<T>(id: string, fn: () => Promise<T>): Promise<T> {
    this.assertOpen();
    if (this.operations.has(id))
      throw new Error(`operation already running: ${id}`);
    // Reserve before invoking fn, including its synchronous prefix.
    const promise = Promise.resolve().then(() => {
      this.assertOpen();
      return fn();
    });
    this.operations.set(id, promise);
    void promise.then(
      () => this.operations.delete(id),
      () => this.operations.delete(id),
    );
    return promise;
  }

  /** Register before opening a child's gate; a closed scope kills it instead. */
  registerChild(child: OwnedChild): void {
    this.children.add(child);
    try {
      this.assertOpen();
    } catch (error) {
      child.kill();
      throw error;
    }
  }

  operationId(prefix: string): string {
    return `${prefix}/${randomUUID()}`;
  }

  close(): void {
    this.closed = true;
    for (const scope of this.scopes) scope.close();
  }

  cancel(): void {
    if (!this.signal.aborted)
      this.controller.abort(new DOMException("aborted", "AbortError"));
    for (const child of this.children) child.kill();
    for (const scope of this.scopes) scope.cancel();
  }

  /**
   * Callback code must cooperate. No timeout can establish that effects stopped.
   * One that failed can be called again, for what it could not end.
   */
  async drain(): Promise<void> {
    while (this.operations.size > 0)
      await Promise.allSettled([...this.operations.values()]);
    await Promise.all([...this.scopes].map((scope) => scope.drain()));
    await Promise.all(
      [...this.children].map(async (child) => {
        await child.drain();
        // Its pid may be another's by the next drain, which would take that for it.
        this.children.delete(child);
      }),
    );
    this.unlink?.();
  }
}
