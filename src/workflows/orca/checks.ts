import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { Exec } from "../../core/execution/api.ts";
import { resolveTrunk } from "../../core/provision/api.ts";
import { type Command, identifier } from "./contracts.ts";
import { atomicText } from "./store.ts";

/**
 * `.orca/checks.json`: the repository's checks, beside `.orca/setup`,
 * machine-local and never committed. The doctor derives and proves them;
 * the controller runs them and gates on their exit codes. `phase` checks
 * gate every item (each review round, every publication); `final` checks
 * run only in final acceptance.
 */
export const repoCheckSchema = Type.Object(
  {
    id: identifier,
    /** A shell command, run as `bash -c <run>`. */
    run: Type.String({ minLength: 1 }),
    /** Seconds. */
    timeout: Type.Integer({ minimum: 1, maximum: 3600 }),
    gate: Type.Union([Type.Literal("phase"), Type.Literal("final")]),
  },
  { additionalProperties: false },
);
export type RepoCheck = Static<typeof repoCheckSchema>;

/** A source's digest, or `-` when the trunk does not hold it. */
const digestSchema = Type.String({ pattern: "^([0-9a-f]{64}|-)$" });

export const checksFileSchema = Type.Object(
  {
    provenance: Type.Object(
      {
        derivedAt: Type.String({ minLength: 1 }),
        /** Repository path → sha256 of what the trunk holds there. */
        sources: Type.Record(Type.String(), digestSchema),
      },
      { additionalProperties: false },
    ),
    checks: Type.Array(repoCheckSchema),
  },
  { additionalProperties: false },
);
export type ChecksFile = Static<typeof checksFileSchema>;

/** `<root>/.orca/checks.json`. */
export function checksFile(root: string): string {
  return path.join(root, ".orca", "checks.json");
}

export type ChecksRead =
  | { state: "absent" }
  | { state: "invalid"; reason: string }
  | { state: "valid"; file: ChecksFile };

/** The installed file, validated; never throws. */
export function readChecks(root: string): ChecksRead {
  let text: string;
  try {
    text = fs.readFileSync(checksFile(root), "utf8");
  } catch {
    return { state: "absent" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { state: "invalid", reason: "not JSON" };
  }
  if (!Check(checksFileSchema, value))
    return { state: "invalid", reason: "schema mismatch" };
  const ids = value.checks.map((check) => check.id);
  const duplicate = ids.find((id, i) => ids.indexOf(id) !== i);
  if (duplicate !== undefined)
    return { state: "invalid", reason: `duplicate check id ${duplicate}` };
  return { state: "valid", file: value };
}

/**
 * The sha256 of what `rev` holds at each path: a blob's bytes or a tree's
 * listing, so a change anywhere under a directory moves it. `-` for a path
 * the tree does not hold.
 */
export async function sourceDigests(
  exec: Exec,
  root: string,
  rev: string | undefined,
  sources: readonly string[],
): Promise<Record<string, string>> {
  const digests: Record<string, string> = {};
  for (const source of [...new Set(sources)].sort()) {
    const shown =
      rev === undefined
        ? undefined
        : await exec.exec("git", ["cat-file", "-p", `${rev}:${source}`], {
            cwd: root,
          });
    digests[source] =
      shown === undefined || shown.code !== 0
        ? "-"
        : createHash("sha256").update(shown.stdout).digest("hex");
  }
  return digests;
}

/** Whether the installed checks still match their sources at the trunk tip. */
export type ChecksStatus =
  | { state: "absent" }
  | { state: "invalid"; reason: string }
  | { state: "current"; file: ChecksFile }
  | { state: "drifted"; file: ChecksFile; changed: string[] };

/**
 * Read-only: whether `.orca/checks.json` exists, validates, and still
 * matches the sources its provenance recorded at `trunk` (the bare
 * repository's default branch when omitted). Drift names each source
 * whose content moved or that appeared or went away.
 */
export async function checksStatus(
  exec: Exec,
  root: string,
  trunk?: string,
): Promise<ChecksStatus> {
  const read = readChecks(root);
  if (read.state !== "valid") return read;
  const recorded = read.file.provenance.sources;
  const rev = await resolveTrunk(exec, root, trunk);
  const now = await sourceDigests(exec, root, rev, Object.keys(recorded));
  const changed = Object.keys(recorded)
    .filter((source) => recorded[source] !== now[source])
    .sort();
  return changed.length
    ? { state: "drifted", file: read.file, changed }
    : { state: "current", file: read.file };
}

export interface InstallChecksOptions {
  /** Repository paths the checks were derived from. */
  sources: readonly string[];
  trunk?: string;
  date?: Date;
}

/**
 * Writes `<root>/.orca/checks.json` with fresh provenance, atomically.
 * The only writer of that provenance. Returns the file written.
 */
export async function installChecks(
  exec: Exec,
  root: string,
  checks: readonly RepoCheck[],
  options: InstallChecksOptions,
): Promise<ChecksFile> {
  const rev = await resolveTrunk(exec, root, options.trunk);
  const file: ChecksFile = {
    provenance: {
      derivedAt: (options.date ?? new Date()).toISOString(),
      sources: await sourceDigests(exec, root, rev, options.sources),
    },
    checks: [...checks],
  };
  if (!Check(checksFileSchema, file))
    throw new Error("the checks do not match the checks.json schema");
  atomicText(checksFile(root), `${JSON.stringify(file, null, 2)}\n`);
  return file;
}

/** A check as the run options carry it: `bash -c <run>`, its timeout in milliseconds. */
export function toCommand(check: RepoCheck): Command {
  return {
    id: check.id,
    command: "bash",
    args: ["-c", check.run],
    timeout: check.timeout * 1000,
  };
}

/**
 * The launch options' checks from the installed file: `phase` checks as
 * `checks`, `final` checks as `finalChecks`. Undefined when the file is
 * absent, invalid, or has no phase check (a run needs at least one).
 */
export function checkDefaults(
  root: string,
): { checks: Command[]; finalChecks: Command[] } | undefined {
  const read = readChecks(root);
  if (read.state !== "valid") return undefined;
  const of = (gate: RepoCheck["gate"]) =>
    read.file.checks.filter((c) => c.gate === gate).map(toCommand);
  const checks = of("phase");
  return checks.length ? { checks, finalChecks: of("final") } : undefined;
}

/** One line per check, as the approval lists and diffs them. */
export function checkLine(check: RepoCheck): string {
  return `${check.id} (${check.gate}, ${check.timeout}s): ${check.run}`;
}

/** `N checks (M final)`: a file's checks in one fact. */
export function countChecks(checks: readonly RepoCheck[]): string {
  const final = checks.filter((c) => c.gate === "final").length;
  return `${checks.length} check${checks.length === 1 ? "" : "s"}${final ? ` (${final} final)` : ""}`;
}

/** The checks half of the readiness line; anything but `current` warns. */
export function checksReadiness(status: ChecksStatus): string {
  switch (status.state) {
    case "current":
      return `Checks: current (${countChecks(status.file.checks)})`;
    case "absent":
      return "Checks: absent — no .orca/checks.json to gate on";
    case "invalid":
      return `Checks: invalid .orca/checks.json (${status.reason})`;
    case "drifted":
      return `Checks: drifted — changed since .orca/checks.json was derived: ${status.changed.join(", ")}`;
  }
}

/** The `.orca/checks.json:` line `/orca doctor` shows first. */
export function describeChecks(status: ChecksStatus): string {
  switch (status.state) {
    case "absent":
      return ".orca/checks.json: absent — nothing to gate on";
    case "invalid":
      return `.orca/checks.json: invalid (${status.reason})`;
    case "current":
      return `.orca/checks.json: current (${countChecks(status.file.checks)}, derived ${status.file.provenance.derivedAt.slice(0, 10)})`;
    case "drifted":
      return `.orca/checks.json: drifted — changed since it was derived: ${status.changed.join(", ")}`;
  }
}
