import * as path from "node:path";
import { generateDiffString } from "@earendil-works/pi-coding-agent";
import type { ToolResult } from "./transcript.ts";

type Args = Record<string, unknown>;

/**
 * How a call of Claude Code's draws as one of Pi's: what Pi's renderer is
 * given in place of the arguments and the result. Only the drawing goes by
 * it; the transcript and the recording keep what Claude said.
 */
export interface ClaudeCall {
  /** Pi's tool whose renderer draws it. */
  as: string;
  /** The arguments, each a text, without which it is no such call. */
  needs: readonly string[];
  /** `cwd` is where the agent works. */
  args(args: Args, cwd: string): Args;
  /** The result of a call that did not fail. */
  result?(result: ToolResult, args: Args): ToolResult;
}

/**
 * A path as Pi's models give it, relative to where the agent works: Claude
 * names most of them in full.
 */
export function near(file: unknown, cwd: string): unknown {
  if (typeof file !== "string" || !path.isAbsolute(file)) return file;
  const relative = path.relative(cwd, file);
  return /^\.\.(?:\/|$)/.test(relative) ? file : relative || ".";
}

/** The line number that Claude's Read puts before each line of a file. */
const GUTTER = /^ *(\d+)[\t→]/;

/** `text` without its line numbers, for as far as they count up by one. */
function withoutGutter(text: string): string {
  const lines = text.split("\n");
  const first = Number(GUTTER.exec(lines[0] ?? "")?.[1]);
  for (const [index, line] of lines.entries()) {
    const gutter = GUTTER.exec(line);
    if (gutter === null || Number(gutter[1]) !== first + index) break;
    lines[index] = line.slice(gutter[0].length);
  }
  return lines.join("\n");
}

/**
 * The most changed lines that a diff is worked out for, and the most work in
 * them for Pi, which compares an old line with a new one word by word: the
 * sum of the squares of their lengths.
 */
const DIFF_LINES = 500;
const DIFF_WORK = 8_000_000;

/**
 * The replaced text and its replacement as the diff of a Pi edit, without
 * line numbers: Claude does not say where in the file they are. The time a
 * diff takes grows with the square of what changed, so a huge change is all
 * of the old lines and then all of the new ones.
 */
function replacementDiff({ old_string, new_string, replace_all }: Args) {
  const before = String(old_string).split("\n");
  const after = String(new_string).split("\n");
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < shorter - head && before.at(-1 - tail) === after.at(-1 - tail))
    tail++;
  const removed = before.slice(head, before.length - tail);
  const added = after.slice(head, after.length - tail);
  const huge =
    removed.length + added.length > DIFF_LINES ||
    [...removed, ...added].reduce((sum, line) => sum + line.length ** 2, 0) >
      DIFF_WORK;
  const lines = huge
    ? [
        ...removed.map((line) => `- ${line}`),
        // Pi compares one old line with one new line below it word by word.
        "",
        ...added.map((line) => `+ ${line}`),
      ]
    : generateDiffString(before.join("\n"), after.join("\n"))
        .diff.split("\n")
        .map((line) => line.replace(/^(.) *\d+ /, "$1 "));
  if (replace_all === true) lines.push("(every occurrence)");
  return lines.map((line) => line.replace(/\t/g, "   ")).join("\n");
}

export const CLAUDE_CALLS: ReadonlyMap<string, ClaudeCall> = new Map([
  [
    "Read",
    {
      as: "read",
      needs: ["file_path"],
      args: ({ file_path, offset, limit }, cwd) => ({
        file_path: near(file_path, cwd),
        offset,
        limit,
      }),
      result: (result) => ({
        ...result,
        content: result.content.map((block) => ({
          ...block,
          text: withoutGutter(block.text),
        })),
      }),
    },
  ],
  [
    "Grep",
    {
      as: "grep",
      needs: ["pattern"],
      args: (
        { pattern, path, glob, type, head_limit, "-i": anyCase },
        cwd,
      ) => ({
        pattern,
        path: near(path, cwd),
        // Pi's row has one place for what narrows a search.
        glob: [glob, type && `type ${type}`, anyCase === true && "-i"]
          .filter(Boolean)
          .join(", "),
        // Zero is Claude's word for no limit.
        limit: head_limit || undefined,
      }),
    },
  ],
  [
    "Glob",
    {
      as: "find",
      needs: ["pattern"],
      args: ({ pattern, path }, cwd) => ({ pattern, path: near(path, cwd) }),
    },
  ],
  [
    "Bash",
    {
      as: "bash",
      needs: ["command"],
      // Claude counts in milliseconds, Pi in seconds.
      args: ({ command, timeout }) => ({
        command,
        timeout: typeof timeout === "number" ? timeout / 1000 : undefined,
      }),
    },
  ],
  [
    "Edit",
    {
      as: "edit",
      needs: ["file_path", "old_string", "new_string"],
      // The path alone: given the texts too, Pi would read the file, which
      // may since have changed, to preview the edit.
      args: ({ file_path }, cwd) => ({ file_path: near(file_path, cwd) }),
      result: (result, args) => ({
        ...result,
        details: {
          diff: replacementDiff(args),
          ...(args.replace_all === true ? { every: true } : {}),
        },
      }),
    },
  ],
  [
    "Write",
    {
      as: "write",
      needs: ["file_path", "content"],
      args: ({ file_path, content }, cwd) => ({
        file_path: near(file_path, cwd),
        content,
      }),
    },
  ],
  [
    "Skill",
    {
      // Pi loads a skill by reading its file, and `read` draws that as one.
      as: "read",
      needs: ["skill"],
      args: ({ skill }) => ({ file_path: `${skill ?? "…"}/SKILL.md` }),
    },
  ],
] satisfies [string, ClaudeCall][]);
