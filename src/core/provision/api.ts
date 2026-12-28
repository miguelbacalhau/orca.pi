/**
 * Worktree provisioning: what `git worktree add` cannot materialize.
 * `.orca/secrets/` is a mirror tree the user fills, placed into a worktree
 * as relative symlinks at ignored paths only; `.orca/setup` is the
 * machine-local script that installs dependencies and generates what a
 * build needs. Both live beside the bare repository, shared with the
 * Claude orca plugin, so one approved script and one secrets tree serve
 * both tools.
 *
 * Provisioning is advisory: `provisionWorktree` never fails its caller.
 * The outcome says what happened, and `provisionWarning` turns a failure
 * into the one line a notification or a stage prompt carries. Registers
 * nothing with Pi.
 */
import type { Exec } from "../execution/api.ts";
import { placeSecrets, type SecretResult } from "./secrets.ts";
import {
  type Arrival,
  type RunSetupOptions,
  runSetup,
  type SetupRun,
} from "./setup.ts";

export type { SecretOutcome, SecretResult } from "./secrets.ts";
export {
  countSecrets,
  placeSecrets,
  removeSecrets,
  secretsDirectory,
} from "./secrets.ts";
export type {
  Arrival,
  EnvelopeResult,
  InstallOptions,
  RunSetupOptions,
  SetupHeader,
  SetupRun,
  SetupStatus,
} from "./setup.ts";
export {
  besideMarkdown,
  CHECK_PROBES,
  candidateBody,
  checkInputs,
  fingerprint,
  installSetup,
  isMarkdown,
  isStamped,
  onlyMarkdown,
  parseHeader,
  probeManifest,
  resolveTrunk,
  restampSetup,
  runSetup,
  SETUP_PROBES,
  SETUP_TIMEOUT_MS,
  sameScript,
  scriptBody,
  setupFile,
  setupStatus,
  sourcePaths,
  splitSetup,
  stampedAlike,
  TIMEOUT_RC,
} from "./setup.ts";
export type {
  CheckProbe,
  CheckProof,
  Verification,
  VerifyOptions,
} from "./verify.ts";
export { proven, verified, verifySetup } from "./verify.ts";

/** One arrival's provisioning, secrets first and the script second. */
export interface Provisioning {
  arrival: Arrival;
  /** Placement results; undefined when the caller asked for no secrets. */
  secrets: SecretResult[] | undefined;
  setup: SetupRun;
  /** A placement that could not run at all, recorded rather than thrown. */
  error: string | undefined;
}

export interface ProvisionOptions extends RunSetupOptions {
  /**
   * Place `.orca/secrets/` first. Off for a checkout made for agents that
   * need none (a snapshot, a spike's scratch worktree): least privilege.
   */
  secrets: boolean;
}

/**
 * The single place-then-run sequence every worktree creator calls right
 * after its `worktree add`. Secrets go in first because an install often
 * needs the `.npmrc` or `.env`. Never rejects except when `signal` aborts:
 * a failed install must not stop the caller, since the agent that works
 * in the worktree next may be the one that fixes the build.
 */
export async function provisionWorktree(
  exec: Exec,
  root: string,
  worktree: string,
  arrival: Arrival,
  options: ProvisionOptions,
): Promise<Provisioning> {
  let secrets: SecretResult[] | undefined;
  let error: string | undefined;
  if (options.secrets) {
    try {
      secrets = await placeSecrets(exec, root, worktree);
    } catch (failure) {
      error = `secrets placement failed: ${String(failure)}`;
    }
  }
  options.signal?.throwIfAborted();
  let setup: SetupRun;
  try {
    setup = await runSetup(root, worktree, arrival, options);
  } catch (failure) {
    options.signal?.throwIfAborted();
    setup = {
      outcome: "failed",
      stamped: undefined,
      rc: undefined,
      seconds: undefined,
      tail: String(failure),
    };
  }
  return { arrival, secrets, setup, error };
}

/** The last non-empty lines of a tail, joined, at most `limit` characters. */
function excerpt(tail: string, limit = 400): string {
  const text = tail
    .trim()
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-6)
    .join(" ⏎ ");
  return text.length > limit ? `…${text.slice(-limit)}` : text;
}

/**
 * `Provisioning: FAILED (rc N) — <tail>` for a failed or timed-out run (or
 * a placement that could not run), undefined otherwise. It is the line a
 * warning shows and the next stage agent's prompt carries.
 */
export function provisionWarning(result: Provisioning): string | undefined {
  const { setup } = result;
  if (setup.outcome === "failed")
    return `Provisioning: FAILED (rc ${setup.rc ?? "?"}) — ${excerpt(setup.tail) || "no output"}`;
  if (setup.outcome === "timeout")
    return `Provisioning: TIMED OUT after ${setup.seconds ?? "?"}s — ${excerpt(setup.tail) || "no output"}`;
  if (result.error !== undefined) return `Provisioning: ${result.error}`;
  return undefined;
}

/** The last non-empty lines of a run's output, each cut to a row. */
function lastLines(tail: string, count = 6): string[] {
  return tail
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "")
    .slice(-count)
    .map((line) => (line.length > 200 ? `${line.slice(0, 199)}…` : line));
}

/**
 * What a person is told of a provisioning that went wrong in the checkout
 * called `name`: what failed, the script's last output a line each, and
 * what to do. Undefined when nothing did. `provisionWarning` is the same
 * for an agent's prompt.
 */
export function provisionSays(
  result: Provisioning,
  name: string,
): string | undefined {
  const { setup } = result;
  const after = [
    "The worktree exists but may lack dependencies. /health setup makes the script again.",
  ];
  const output = (): string[] => {
    const lines = lastLines(setup.tail ?? "");
    return lines.length === 0
      ? ["It printed nothing."]
      : ["Its last output:", ...lines.map((line) => `  ${line}`)];
  };
  if (setup.outcome === "failed")
    return [
      `The setup script failed in ${name}${setup.rc === undefined ? "" : ` (exit code ${setup.rc})`}.`,
      ...output(),
      ...after,
    ].join("\n");
  if (setup.outcome === "timeout")
    return [
      `The setup script was stopped in ${name}: it had not finished${setup.seconds === undefined ? "" : ` after ${setup.seconds} s`}.`,
      ...output(),
      ...after,
    ].join("\n");
  if (result.error !== undefined)
    return `The secret files could not be linked into ${name}: ${result.error.replace(/^secrets placement failed: /, "")}`;
  return undefined;
}

/** Why a secret file was not linked, for a person; undefined for one that was. */
export function secretSays(secret: SecretResult): string | undefined {
  switch (secret.outcome) {
    case "unignored":
      return `${secret.path}: git does not ignore this path, so it was not linked (add it to .gitignore)`;
    case "skipped-exists":
      return `${secret.path}: a file is already there`;
    case "skipped-error":
      return `${secret.path}: could not be linked`;
    default:
      return undefined;
  }
}

/** Secret destinations that were refused, for a warning: unignored or blocked by an existing file. */
export function refusedSecrets(result: Provisioning): SecretResult[] {
  return (result.secrets ?? []).filter(
    (secret) =>
      secret.outcome === "unignored" ||
      secret.outcome === "skipped-exists" ||
      secret.outcome === "skipped-error",
  );
}
