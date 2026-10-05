import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorktreeSnapshot } from "../../../src/core/worktree/api.ts";
import { readPullRequests } from "../../../src/modes/git/mode.ts";
import { store as worktrees } from "../../../src/session/worktrees/store.ts";
import {
  prRow,
  readyRepo,
  resetGithubStore,
} from "../../core/github/fixture.ts";

const entry = (name: string, branch: string | undefined, head: string) => ({
  path: `/r/${name}`,
  name,
  head,
  branch,
  locked: false,
  lockedReason: undefined,
});
const snapshot: WorktreeSnapshot = {
  root: "/r",
  commonDir: "/r/.bare",
  active: "/r/feature-x",
  default: "/r/main",
  entries: [
    entry("main", "main", "m0"),
    entry("feature-x", "feature/x", "aaa111"),
    entry("feature-y", "feature/y", "ccc333"),
    entry("detached", undefined, "ddd444"),
  ],
};

beforeEach(() => {
  resetGithubStore();
  worktrees.set(snapshot);
});
afterEach(() => {
  worktrees.set(undefined);
});

describe("readPullRequests", () => {
  it("joins the index to the checkouts and counts ahead only where heads differ", async () => {
    const exec = readyRepo((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return {
          stdout: JSON.stringify([
            prRow(),
            prRow({
              number: 129,
              url: "https://github.com/o/r/pull/129",
              headRefName: "feature/y",
              headRefOid: "bbb222",
            }),
          ]),
        };
      }
      if (command === "git" && args[0] === "rev-list") return { stdout: "2\n" };
      return undefined;
    });
    const index = await readPullRequests(exec as unknown as ExtensionAPI);
    expect(index?.prs.map((pr) => pr.number)).toEqual([128, 129]);
    expect(index?.ahead.get(128)).toBe(0);
    expect(index?.ahead.get(129)).toBe(2);
    // One rev-list, from the one checkout whose head is not the pull
    // request's, and it runs in that checkout.
    const counts = exec.calls.filter((call) => call.args[0] === "rev-list");
    expect(counts).toHaveLength(1);
    expect(counts[0]?.cwd).toBe("/r/feature-y");
    expect(counts[0]?.args).toContain("bbb222..HEAD");
  });

  it("is undefined outside a layout and when GitHub is unavailable", async () => {
    worktrees.set(undefined);
    const exec = readyRepo(() => undefined);
    expect(
      await readPullRequests(exec as unknown as ExtensionAPI),
    ).toBeUndefined();
    expect(exec.calls).toEqual([]);
    worktrees.set(snapshot);
    const missing = readyRepo((command, args) =>
      command === "gh" && args[0] === "--version"
        ? { code: 127, stderr: "gh: command not found" }
        : undefined,
    );
    expect(
      await readPullRequests(missing as unknown as ExtensionAPI),
    ).toBeUndefined();
  });
});
