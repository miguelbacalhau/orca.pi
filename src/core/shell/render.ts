import type { Component } from "@earendil-works/pi-tui";
import { plainText, wordsCapped } from "../layout/api.ts";
import { Lines, type RowSource } from "../notice/api.ts";
import { TOOL_COLOR } from "../theme/api.ts";
import {
  type Call,
  type CallRow,
  callRenderers,
  type Renderers,
  soFar,
} from "./call.ts";
import { whyFailed } from "./failure.ts";
import type { CallGroups } from "./groups.ts";

/** Pi's shell tools: which of them a session has goes by the system it runs on. */
export const isShell = (name: string): boolean =>
  name === "bash" || name === "powershell";

/** The voice of the model's shell calls. */
const SHELL: RowSource = { name: "Shell", color: TOOL_COLOR };

/** The most characters of a command that a failed call's row says, which is wrapped and never cut. */
const FAILED_CHARS = 240;

/**
 * How the last line of what a command printed, which Pi's shell tools add
 * to a call that failed, says how it ended: in words of the row, and where
 * the output before it ends.
 */
const ENDINGS: readonly [RegExp, (match: RegExpExecArray) => string][] = [
  [
    /(?:^|\n\n)Command exited with code (-?\d+)\s*$/,
    ([, code]) => `exit ${code}`,
  ],
  [
    /(?:^|\n\n)Command timed out after ([\d.]+) seconds\. The shell exited with code (-?\d+) after ([\d.]+) seconds[^\n]*$/,
    ([, seconds, code, ended]) =>
      `exit ${code} after ${ended} s, but what it started ran on until the timeout of ${seconds} s`,
  ],
  [
    /(?:^|\n\n)Command timed out after ([\d.]+) seconds[^\n]*$/,
    ([, seconds]) => `timed out after ${seconds} s`,
  ],
  [/(?:^|\n\n)Command aborted\s*$/, () => "stopped"],
  [
    /(?:^|\n\n)Command terminated without an exit code\s*$/,
    () => "ended without an exit code",
  ],
];

/** How a failed call ended, and its output without the line that says so. */
export function endingOf(text: string): { how?: string; output: string } {
  for (const [ending, says] of ENDINGS) {
    const match = ending.exec(text);
    if (match) return { how: says(match), output: text.slice(0, match.index) };
  }
  return { output: text };
}

/** The lines of the command a call runs, safe to draw. */
function commandOf({ args }: Call): string[] {
  // Pi runs a number or a truth value as the text it makes.
  const given: unknown = args.command;
  const command =
    typeof given === "string"
      ? given
      : typeof given === "number" || typeof given === "boolean"
        ? String(given)
        : "";
  return plainText(command.trim().replace(/\t/g, "  ")).split("\n");
}

/** How long a command ran, as its tool's renderer says it: nothing under a second. */
function ranFor(timer: Component | undefined): string[] {
  const said = plainText((timer?.render(80) ?? []).join(" "));
  const time = /(?:Took|Elapsed) (\S.*\S)/.exec(said)?.[1];
  return time === undefined || /^0\.\ds$/.test(time) ? [] : [time];
}

/** The clock of an opened call, by what its rows share. */
const timers = new WeakMap<Call, Component | undefined>();

const row = (tool: string, base: Renderers): CallRow => ({
  tool,
  source: SHELL,
  one(call, opened) {
    const [first = "", ...rest] = commandOf(call);
    const said = call.state === "failed" ? (call.result?.text ?? "") : "";
    const { how } = endingOf(said);
    // One that never ran has no output to open for why.
    const ended =
      how !== undefined
        ? [how]
        : call.refused && !opened
          ? whyFailed(said)
          : [];
    if (!opened)
      return {
        text:
          call.state === "failed" ? wordsCapped(first, FAILED_CHARS) : first,
        details: [
          ...ended,
          ...(rest.length
            ? [`${rest.length} more line${rest.length === 1 ? "" : "s"}`]
            : []),
        ],
      };
    const { timeout } = call.args;
    return {
      text: first,
      details: [
        ...ended,
        ...ranFor(timers.get(call)),
        ...(timeout ? [`timeout ${timeout}s`] : []),
      ],
    };
  },
  several(group, call) {
    if (!group.working)
      return {
        text: `${group.count} commands`,
        details: group.failed ? [`${group.failed} failed`] : [],
      };
    const [first = ""] = commandOf(call);
    return { text: soFar(group.count, "commands", first) };
  },
  // Its drawing is dropped, but it starts the row's clock.
  call(args, theme, context, call) {
    base.renderCall?.(args, theme, context);
    const [, ...rest] = commandOf(call);
    return rest.length
      ? new Lines(rest.map((line) => theme.fg("text", line)))
      : undefined;
  },
  result(result, options, theme, context, call) {
    // It ends the row's clock, and is asked for no more than what that says:
    // the time goes with the command, not under its output.
    timers.set(
      call,
      base.renderResult?.(
        { content: [], details: undefined },
        options,
        theme,
        context,
      ),
    );
    const failed = context.isError === true;
    const text = endingOf(call.result?.text ?? "").output;
    return () =>
      base.renderResult?.(
        failed ? { ...result, content: [{ type: "text", text }] } : result,
        options,
        theme,
        { ...context, state: {}, durationMs: undefined },
      );
  },
});

/**
 * How a shell tool draws: the model's commands, in the chat's one grammar
 * (`call.ts`). A reply's are one row: the command when it is the only one,
 * `3 commands so far · command` while the reply goes on, `7 commands ·
 * 1 failed` after it. Opened, every call is its whole command and what
 * `base` shows of the output. `base` is asked for every call even though
 * little of it is drawn, since it starts and stops the row's timer.
 */
export const shellRenderers = <R extends Renderers>(
  name: string,
  base: R,
  groups?: CallGroups,
): R => ({ ...base, ...callRenderers(row(name, base), groups) });
