import { randomUUID } from "node:crypto";
import type { Ownership } from "./ownership.ts";

export interface OwnedChild {
  kill(): void;
  /** Must resolve only after exit, never merely after cancellation was requested. */
  drain(): Promise<void>;
}

export class ExecutionScope {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private closed = false;
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly children = new Set<OwnedChild>();
  private readonly scopes = new Set<ExecutionScope>();
  private readonly unlink?: () => void;

  constructor(
    readonly ownership?: Ownership,
    signal?: AbortSignal,
  ) {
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
    const scope = new ExecutionScope(this.ownership, this.signal);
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

  /** Persist before opening a child's registration gate. A failed write closes the gate. */
  registerChild(
    identity: { id: string; pid: number | null },
    child: OwnedChild,
  ): void {
    this.children.add(child);
    try {
      this.assertOpen();
      this.ownership?.record({ type: "child", ...identity });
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

  /** Callback code must cooperate. No timeout can establish that effects stopped. */
  async drain(): Promise<void> {
    while (this.operations.size > 0)
      await Promise.allSettled([...this.operations.values()]);
    await Promise.all([...this.scopes].map((scope) => scope.drain()));
    await Promise.all([...this.children].map((child) => child.drain()));
    this.unlink?.();
  }
}
