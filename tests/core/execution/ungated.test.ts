import { describe, expect, it } from "vitest";
import * as execution from "../../../src/core/execution/api.ts";
import { gitUngated } from "./ungated.ts";

const { ExecutionScope } = execution;
const ungated = (scope: InstanceType<typeof ExecutionScope>) =>
  gitUngated(execution).scopedExec(scope);

describe("git without the gate", () => {
  it("answers as the gated one does, a failure too", async () => {
    const scope = new ExecutionScope();
    const gated = execution.scopedExec(scope);
    const failing = ["rev-parse", "--verify"];
    expect((await gated("git", failing)).code).not.toBe(0);
    for (const args of [["--version"], failing])
      expect(await ungated(scope)("git", args)).toEqual(
        await gated("git", args),
      );
    await scope.drain();
  });

  it("leaves every other command to the gated one", async () => {
    const scope = new ExecutionScope();
    const asked: string[] = [];
    const answer = {
      stdout: "",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    };
    const recorded = gitUngated({
      ...execution,
      scopedExec: () => async (command) => {
        asked.push(command);
        return answer;
      },
    }).scopedExec(scope);
    expect(await recorded("sh", ["-c", "true"])).toBe(answer);
    expect(await recorded("env", ["git", "--version"])).toBe(answer);
    await recorded("git", ["--version"]);
    expect(asked).toEqual(["sh", "env"]);
    await scope.drain();
  });

  it("ends when git does, whatever git left holding its output", async () => {
    const scope = new ExecutionScope();
    const started = Date.now();
    const result = await ungated(scope)("git", [
      "-c",
      "alias.leave=!sleep 600 & echo done",
      "leave",
    ]);
    expect(result).toMatchObject({ stdout: "done\n", code: 0, killed: false });
    await scope.drain();
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("is killed with its group by its scope, by a signal and by its timeout", async () => {
    const wait = ["-c", "alias.wait=!sleep 600", "wait"];
    const scope = new ExecutionScope();
    const cancelled = ungated(scope)("git", wait);
    setTimeout(() => scope.cancel(), 100);
    await expect(cancelled).resolves.toMatchObject({ killed: true });
    await scope.drain();
    await expect(ungated(scope)("git", ["--version"])).rejects.toThrow();

    const other = new ExecutionScope();
    const stop = new AbortController();
    const stopped = ungated(other)("git", wait, { signal: stop.signal });
    setTimeout(() => stop.abort(), 100);
    await expect(stopped).resolves.toMatchObject({ killed: true });
    await expect(
      ungated(other)("git", wait, { timeout: 100 }),
    ).resolves.toMatchObject({ killed: true });
    await other.drain();
  });
});
