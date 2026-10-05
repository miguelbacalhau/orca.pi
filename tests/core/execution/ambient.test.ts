import { describe, expect, it } from "vitest";
import {
  currentExecutionScope,
  ExecutionScope,
  withExecutionScope,
} from "../../../src/core/execution/api.ts";

describe("ambient execution scope", () => {
  it("is undefined outside withExecutionScope", () => {
    expect(currentExecutionScope()).toBeUndefined();
  });

  it("propagates through awaits, and the innermost scope wins", async () => {
    const outer = new ExecutionScope();
    const inner = outer.fork();
    const seen = await withExecutionScope(outer, async () => {
      await Promise.resolve();
      const before = currentExecutionScope();
      const nested = await withExecutionScope(inner, async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return currentExecutionScope();
      });
      return { before, nested, after: currentExecutionScope() };
    });
    expect(seen.before).toBe(outer);
    expect(seen.nested).toBe(inner);
    expect(seen.after).toBe(outer);
  });
});
