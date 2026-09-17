import { isDeepStrictEqual } from "node:util";
import type { Static, TSchema } from "typebox";
import { Type } from "typebox";
import { Check } from "typebox/value";
import {
  type ExecutionScope,
  ManualRecovery,
  scopedExec,
} from "../execution/api.ts";
import { currentExecutionScope, withExecutionScope } from "../subagents/api.ts";
import { describeSchemaFailure } from "./contracts.ts";

export interface Checkpoint {
  id: string;
  version: number;
  input: unknown;
  attempt: number;
  status: "started" | "completed" | "failed" | "cancelled";
  metadata?: unknown;
  output?: unknown;
}

/**
 * Reads and writes must fail closed. A write returns only after the complete
 * record and its namespace are crash durable (fsync for the journal adapter).
 * Callers hold lineage ownership throughout read, recovery, effects and drain.
 */
export interface CheckpointStore {
  read(): readonly unknown[];
  write(checkpoint: Checkpoint): void;
}

export interface StepContext<M extends TSchema = TSchema> {
  readonly signal: AbortSignal;
  readonly attempt: number;
  readonly exec: ReturnType<typeof scopedExec>;
  /** Persist externally observable operation IDs BEFORE the associated effect. */
  intent(metadata: Static<M>): void;
}
export type RecoveryDecision<R> =
  | { action: "completed"; value: R }
  | { action: "restart" }
  | { action: "manual"; reason: string };
export interface StepDefinition<
  I extends TSchema,
  O extends TSchema,
  M extends TSchema = TSchema,
> {
  id: string;
  version: number;
  input: I;
  output: O;
  metadata?: M;
  /** Total attempts over the lineage. No implicit retry loop. Default 1. */
  maxAttempts?: number;
  recovery?:
    | { kind: "reuse" }
    | {
        kind: "reconcile";
        reconcile(
          context: StepContext<M>,
          input: Static<I>,
          checkpoint: Readonly<Checkpoint>,
        ): Promise<RecoveryDecision<Static<O>>>;
      };
}

export type StepRunner = <
  I extends TSchema,
  O extends TSchema,
  M extends TSchema = TSchema,
>(
  definition: StepDefinition<I, O, M>,
  input: Static<I>,
  run: (context: StepContext<M>, input: Static<I>) => Promise<Static<O>>,
) => Promise<Static<O>>;

const checkpointSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    version: Type.Integer({ minimum: 1 }),
    input: Type.Unknown(),
    attempt: Type.Integer({ minimum: 1 }),
    status: Type.Union([
      Type.Literal("started"),
      Type.Literal("completed"),
      Type.Literal("failed"),
      Type.Literal("cancelled"),
    ]),
    metadata: Type.Optional(Type.Unknown()),
    output: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);

/** Require lossless JSON; undefined, nonfinite numbers and class instances are not durable values. */
export function durableValue<T>(value: T): T {
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error("checkpoint value is not JSON");
  const parsed = JSON.parse(text);
  if (!isDeepStrictEqual(value, parsed))
    throw new Error("checkpoint value is not lossless JSON");
  return parsed;
}

export function createStepRunner(
  scope: ExecutionScope,
  store: CheckpointStore,
): StepRunner {
  const latest = new Map<string, Checkpoint>();
  for (const value of store.read()) {
    if (!Check(checkpointSchema, value))
      throw new Error("malformed checkpoint record");
    const record = value as Checkpoint;
    const prior = latest.get(record.id);
    if (
      prior &&
      (record.version !== prior.version ||
        !isDeepStrictEqual(record.input, prior.input) ||
        record.attempt < prior.attempt ||
        record.attempt > prior.attempt + 1)
    ) {
      throw new Error(`inconsistent checkpoint history: ${record.id}`);
    }
    latest.set(record.id, durableValue(record));
  }
  const active = new Set<string>();
  return async (definition, suppliedInput, run) => {
    scope.assertOpen();
    const { id, version } = definition;
    if (!id || !Number.isInteger(version) || version < 1)
      throw new Error("step requires a stable ID and positive version");
    if (active.has(id)) throw new Error(`step already running: ${id}`);
    const limit = definition.maxAttempts ?? 1;
    if (!Number.isInteger(limit) || limit < 1)
      throw new Error("maxAttempts must be a positive integer");
    const input = durableValue(suppliedInput);
    const validate = (label: string, schema: TSchema, value: unknown) => {
      const failure = describeSchemaFailure(
        `${label} of step ${id}`,
        schema,
        value,
      );
      if (failure) throw new Error(failure);
    };
    validate("input", definition.input, input);
    const previous = latest.get(id);
    if (
      previous &&
      (previous.version !== version ||
        !isDeepStrictEqual(previous.input, input))
    )
      throw new Error(`checkpoint input/version mismatch for ${id}`);
    if (previous?.metadata !== undefined) {
      if (!definition.metadata)
        throw new Error(`checkpoint metadata schema missing for ${id}`);
      validate("metadata", definition.metadata, previous.metadata);
    }
    if (previous?.status === "completed")
      validate("persisted output", definition.output, previous.output);
    const owner = currentExecutionScope() ?? scope;
    const child = owner.fork();
    active.add(id);
    let current: Checkpoint = previous
      ? durableValue(previous)
      : { id, version, input, attempt: 1, status: "started" };
    const save = (record: Checkpoint, drained = false) => {
      scope.assertOpen();
      owner.assertOpen();
      child.signal.throwIfAborted();
      if (!drained) child.assertOpen();
      const copy = durableValue(record);
      try {
        store.write(copy);
      } catch (error) {
        // A failed append may have left a partial line in the shared ledger.
        // No sibling may acknowledge later intent until a new owner reloads
        // and validates (or repairs a truncated tail of) that ledger.
        scope.cancel();
        throw error;
      }
      latest.set(id, copy);
      current = copy;
    };
    const context: StepContext = {
      signal: child.signal,
      get attempt() {
        return current.attempt;
      },
      exec: scopedExec(child),
      intent(metadata) {
        if (!definition.metadata)
          throw new Error(`metadata schema required for ${id}`);
        validate("metadata", definition.metadata, metadata);
        save({ ...current, metadata: durableValue(metadata) });
      },
    };
    try {
      return await owner.run(`step/${id}`, async () => {
        const complete = async (value: unknown) => {
          child.assertOpen();
          validate("output", definition.output, value);
          const output = durableValue(value);
          child.close();
          await child.drain();
          save({ ...current, status: "completed", output }, true);
          return durableValue(output) as Static<typeof definition.output>;
        };
        if (previous) {
          if (
            definition.recovery?.kind === "reuse" &&
            previous.status === "completed"
          )
            return durableValue(previous.output) as Static<
              typeof definition.output
            >;
          if (definition.recovery?.kind !== "reconcile")
            throw new ManualRecovery(
              `step ${id} has no recovery contract for ${previous.status}`,
            );
          const decision = await withExecutionScope(child, () =>
            definition.recovery?.kind === "reconcile"
              ? definition.recovery.reconcile(
                  context,
                  input,
                  durableValue(previous),
                )
              : Promise.reject(new Error("recovery changed")),
          );
          child.assertOpen();
          if (decision.action === "manual")
            throw new ManualRecovery(decision.reason);
          if (decision.action === "completed") return complete(decision.value);
          if (decision.action !== "restart")
            throw new Error(`invalid recovery decision for ${id}`);
          if (previous.attempt >= limit)
            throw new Error(`attempt limit reached for ${id}`);
          current = {
            id,
            version,
            input,
            attempt: previous.attempt + 1,
            status: "started",
          };
        }
        save(current);
        try {
          return await complete(
            await withExecutionScope(child, () => run(context, input)),
          );
        } catch (error) {
          if (!child.signal.aborted)
            save({ ...current, status: "failed" }, true);
          throw error;
        }
      });
    } finally {
      child.close();
      await child.drain();
      active.delete(id);
    }
  };
}
