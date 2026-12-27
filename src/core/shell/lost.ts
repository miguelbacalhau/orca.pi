import type { SessionCalls } from "./session.ts";

/** Every call of Pi's own chat; none before the extension's wiring follows them. */
let calls: SessionCalls | undefined;

export const followLost = (followed: SessionCalls): void => {
  calls = followed;
};

/**
 * Whether a call of Pi's own chat has no result and gets none, as its session
 * ended first: Pi draws it as one that waits, for good. Of a call elsewhere,
 * as in a room, this knows nothing, and says no.
 */
export const isLost = (callId: string): boolean => calls?.lost(callId) === true;

/** What had come of each call that `lostResult` made a result for, by the content of that. */
const made = new WeakMap<object, readonly unknown[]>();

/**
 * The result of a call that never got one, for a view that is not Pi's own
 * chat: `had` is what of it had come. A row of ours tells it by its content
 * (`lostContent`) and says that nobody knows what came of the call; any other
 * renderer draws it as a failure, for the reason that `note` gives.
 */
export function lostResult<T>(
  had: { content: readonly T[]; details?: unknown } | undefined,
  note: T,
) {
  const content = [...(had?.content ?? []), note];
  made.set(content, had?.content ?? []);
  return {
    content,
    ...(had?.details === undefined ? {} : { details: had.details }),
    isError: true as const,
  };
}

/** What had come of a call by the content of its result, if `lostResult` made that. */
export const lostContent = (
  content: unknown,
): readonly unknown[] | undefined =>
  Array.isArray(content) ? made.get(content) : undefined;
