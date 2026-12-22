import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import type { WorktreeSnapshot } from "../../../src/core/worktree/api.ts";
import { readPullRequests } from "../../../src/modes/git/mode.ts";
import { prRow, readyRepo } from "../../core/github/fixture.ts";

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
  scratch: [],
  entries: [
    entry("main", "main", "m0"),
    entry("feature-x", "feature/x", "aaa111"),
    entry("feature-y", "feature/y", "ccc333"),
  ],
};

// Each test file gets its own module graph, so the session's GitHub cache
// starts empty here; the one test that reaches GitHub probes it once.
describe("readPullRequests", () => {
  it("is undefined outside a layout, without running anything", async () => {
    const exec = readyRepo(() => undefined);
    expect(
      await readPullRequests(exec as unknown as ExtensionAPI, undefined),
    ).toBeUndefined();
    expect(exec.calls).toEqual([]);
  });

  it("joins the index to the layout's checkouts", async () => {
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
    const index = await readPullRequests(
      exec as unknown as ExtensionAPI,
      snapshot,
    );
    expect(index?.prs.map((pr) => pr.number)).toEqual([128, 129]);
    expect(index?.ahead.get(128)).toBe(0);
    expect(index?.ahead.get(129)).toBe(2);
  });
});
