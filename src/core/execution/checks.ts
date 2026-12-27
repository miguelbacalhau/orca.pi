import type { Exec } from "./api.ts";

export interface CheckCommand {
  id: string;
  command: string;
  args: string[];
  timeout: number;
}
export interface CheckEvidence {
  id: string;
  ok: boolean;
  code: number;
  killed: boolean;
  detail: string;
  output: string;
}

/**
 * `text` as one word of a POSIX shell, quoted when it has to be: in single
 * quotes, where a shell expands nothing, so a line of such words reads back
 * as exactly those words.
 */
export const shellWord = (text: string): string =>
  /^[A-Za-z0-9_./:=@%+,-]+$/.test(text)
    ? text
    : `'${text.replaceAll("'", "'\\''")}'`;

/** Execution errors propagate. A nonzero exit is evidence, never a transport error. */
export async function executeCheck(
  exec: Exec,
  cwd: string,
  command: CheckCommand,
  output: string,
  signal: AbortSignal,
  validate: () => Promise<void>,
): Promise<CheckEvidence> {
  signal.throwIfAborted();
  const result = await exec
    .exec(
      "env",
      [`ORCA_OUTPUT_DIR=${output}`, command.command, ...command.args],
      { cwd, timeout: command.timeout, signal },
    )
    .finally(async () => {
      if (!signal.aborted) await validate();
    });
  signal.throwIfAborted();
  return {
    id: command.id,
    ok: !result.killed && result.code === 0,
    code: result.code,
    killed: result.killed,
    detail: `${result.stdout}\n${result.stderr}`,
    output,
  };
}
