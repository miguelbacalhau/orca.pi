/**
 * A stub `Exec` over recorded `gh --json` payloads, and the payloads
 * themselves. Not a test file: vitest does not collect it; tsc and Biome
 * check it like any `.ts`. Nothing here spawns a process, so no test in this
 * directory reaches the network or needs `gh` installed.
 */
import type { ExecResult } from "@earendil-works/pi-coding-agent";
import type { Exec } from "../../../src/core/execution/api.ts";
import { github } from "../../../src/core/github/api.ts";

/** The `github` store as a fresh session has it. */
export function resetGithubStore(): void {
  github.set({
    capability: undefined,
    index: undefined,
    detail: new Map(),
    pending: new Set(),
    lastFailure: undefined,
  });
}

export interface ExecCall {
  command: string;
  args: string[];
  cwd: string | undefined;
  signal: AbortSignal | undefined;
}

/**
 * An `Exec` answering from `reply`, which sees the command and its arguments
 * and returns whatever part of an `ExecResult` matters; an undefined reply
 * is a command the stub was not told about, and fails loudly rather than
 * quietly succeeding.
 */
export function stubExec(
  reply: (command: string, args: string[]) => Partial<ExecResult> | undefined,
): Exec & { calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  return {
    calls,
    exec: async (command, args, options) => {
      calls.push({
        command,
        args,
        cwd: options?.cwd,
        signal: options?.signal,
      });
      const answer = reply(command, args);
      return {
        stdout: "",
        stderr: answer === undefined ? `no stub for ${command}` : "",
        code: answer === undefined ? 127 : 0,
        killed: false,
        ...answer,
      };
    },
  };
}

/** `gh --version` and `gh auth status` answering yes, and an origin. */
export function readyRepo(
  reply: (command: string, args: string[]) => Partial<ExecResult> | undefined,
  remote = "git@github.com:o/r.git",
): Exec & { calls: ExecCall[] } {
  return stubExec((command, args) => {
    if (command === "gh" && args[0] === "--version") return { stdout: "2.0.0" };
    if (command === "gh" && args[0] === "auth") return {};
    if (
      command === "git" &&
      args[0] === "config" &&
      args.includes("remote.origin.url")
    ) {
      return { stdout: remote };
    }
    return reply(command, args);
  });
}

/** One `gh pr list` row, as `gh` prints it. */
export function prRow(over: Record<string, unknown> = {}): unknown {
  return {
    number: 128,
    title: "feat: add auth",
    url: "https://github.com/o/r/pull/128",
    headRefName: "feature/x",
    headRefOid: "aaa111",
    baseRefName: "main",
    isDraft: false,
    isCrossRepository: false,
    reviewDecision: "APPROVED",
    statusCheckRollup: [
      { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
    ],
    author: { login: "alice", is_bot: false },
    updatedAt: "2026-09-01T00:00:00Z",
    ...over,
  };
}

/** A `gh api graphql` response for one pull request. */
export function detailPayload(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          headRefOid: "aaa111",
          reviewThreads: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                id: "T_1",
                path: "src/auth.ts",
                line: 42,
                isResolved: false,
                isOutdated: false,
                comments: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      author: { login: "bob", __typename: "User" },
                      body: "Handle the null case.",
                      createdAt: "2026-09-01T00:00:00Z",
                      url: "https://github.com/o/r/pull/128#discussion_r1",
                      diffHunk: "@@ -1,3 +1,4 @@\n+const t = read();",
                    },
                  ],
                },
              },
              {
                id: "T_2",
                path: "src/bot.ts",
                line: null,
                isResolved: false,
                isOutdated: false,
                comments: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      author: { login: "dependabot", __typename: "Bot" },
                      body: "Bumped.",
                      createdAt: "2026-09-01T00:00:00Z",
                      url: "https://github.com/o/r/pull/128#discussion_r2",
                      diffHunk: "",
                    },
                  ],
                },
              },
            ],
          },
          reviews: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: null,
                state: "CHANGES_REQUESTED",
                body: "One thing.",
                url: "https://github.com/o/r/pull/128#pullrequestreview-1",
              },
            ],
          },
          comments: { pageInfo: { hasNextPage: false }, nodes: [] },
          ...over,
        },
      },
    },
  });
}
