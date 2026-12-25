import * as fs from "node:fs";
import * as path from "node:path";
import { type Exec, probeOwnership } from "../../core/execution/api.ts";
import { type SetupStatus, setupStatus } from "../../core/provision/api.ts";
import { type ChecksStatus, checksStatus, countChecks } from "./checks.ts";
import { sessionLock } from "./objective-owner.ts";
import {
  executorLock,
  objectiveKeys,
  planningLock,
} from "./objective-store.ts";
import type { Repository } from "./store.ts";

/**
 * The health issues Orca can determine itself: what is wrong with the
 * repository's setup, its checks and its locks right now. They are computed
 * from the facts while those hold and never written as a record, so a fix
 * by any route makes them vanish. Only what the user decided about one is
 * stored, as a mark bound to `state`.
 */

/** `blocking` stops a build from starting; `warning` does not. */
export type LiveLevel = "blocking" | "warning";

export interface LiveIssue {
  /** `setup`, `checks`, or `lock:<objective>:<name>`. */
  id: string;
  level: LiveLevel;
  /** One line for a row. */
  title: string;
  cause: string;
  /** What the facts are, so that a dismissal holds for these alone. */
  state: string;
  /** The doctor's deep pass fixes it, or the user does by hand. */
  fix: "setup" | "manual";
  /** What to do, for what is fixed by hand. */
  advice?: string;
  evidence: string[];
}

/** A lock without an owner's record, which an older Orca build left. */
export interface LegacyLock {
  objective: string;
  /** `executor`, `planning` or `session`. */
  name: string;
  directory: string;
}

export interface LiveFacts {
  setup: SetupStatus;
  checks: ChecksStatus;
  locks: LegacyLock[];
}

/** Whether `id` is a live issue's and not an entry's or a signal's. */
export function isLiveId(id: string): boolean {
  return id === "setup" || id === "checks" || id.startsWith("lock:");
}

/** Whether `file` is there; what cannot be looked at throws, and is not taken for gone. */
function present(file: string): boolean {
  try {
    fs.statSync(file);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** The locks of the repository's objectives that an older build left. Asks git nothing. */
export function legacyLocks(repo: Repository): LegacyLock[] {
  const found: LegacyLock[] = [];
  // Whatever cannot be looked at throws: a lock that was not seen is not
  // known to be gone, and nothing is settled on a look that failed.
  for (const objective of objectiveKeys(repo))
    for (const [name, directory] of [
      ["executor", executorLock(repo, objective)],
      ["planning", planningLock(repo, objective)],
      ["session", sessionLock(repo, objective)],
    ] as const) {
      // Only a lock without its record is asked about: a probe of one
      // that has it may ask the system for its owner.
      if (!present(directory) || present(path.join(directory, "owner.json")))
        continue;
      if (probeOwnership(directory).verdict === "legacy")
        found.push({ objective, name, directory });
    }
  return found;
}

/** The facts the live issues are worked out from. Asks git: never on a timer. */
export async function readLiveFacts(
  exec: Exec,
  repo: Repository,
): Promise<LiveFacts> {
  return {
    setup: await setupStatus(exec, repo.root),
    checks: await checksStatus(exec, repo.root),
    locks: legacyLocks(repo),
  };
}

function checksIssue(checks: ChecksStatus): LiveIssue | undefined {
  const base = { id: "checks", fix: "setup" as const };
  switch (checks.state) {
    case "absent":
      return {
        ...base,
        level: "blocking",
        title: "No checks yet: a build cannot start",
        cause:
          "There is no .orca/checks.json, so a build has no checks to gate its phases on and is refused.",
        state: "absent",
        evidence: [".orca/checks.json: absent"],
      };
    case "invalid":
      return {
        ...base,
        level: "blocking",
        title: `The checks do not read (${checks.reason}): a build cannot start`,
        cause: `.orca/checks.json is invalid (${checks.reason}), so a build is refused.`,
        state: `invalid:${checks.reason}`,
        evidence: [`.orca/checks.json: invalid (${checks.reason})`],
      };
    default: {
      const { file } = checks;
      if (!file.checks.some((check) => check.gate === "phase"))
        return {
          ...base,
          level: "blocking",
          title: "No check gates a phase: a build cannot start",
          cause:
            ".orca/checks.json has no phase check, so a build has nothing to gate its phases on and is refused.",
          state: `no-phase:${file.provenance.derivedAt}`,
          evidence: [`.orca/checks.json: ${countChecks(file.checks)}`],
        };
      if (checks.state === "current") return undefined;
      return {
        ...base,
        level: "warning",
        title: `The checks drifted from their sources: ${checks.changed.join(", ")}`,
        cause:
          "What .orca/checks.json was derived from changed on the trunk since, so the checks may no longer be the repository's.",
        state: `drifted:${checks.current}`,
        evidence: checks.changed.map((source) => `${source}: changed`),
      };
    }
  }
}

function setupIssue(setup: SetupStatus): LiveIssue | undefined {
  const base = {
    id: "setup",
    fix: "setup" as const,
    level: "warning" as const,
  };
  switch (setup.state) {
    case "current":
      return undefined;
    case "absent":
      return {
        ...base,
        title: "Not set up yet: new worktrees get tracked files only",
        cause:
          "There is no .orca/setup, so a new worktree has no dependencies and nothing that is generated.",
        state: "absent",
        evidence: [".orca/setup: absent"],
      };
    case "unstamped":
      return {
        ...base,
        title:
          "The setup script is unstamped: nothing checks it against the repository",
        cause:
          ".orca/setup was written by hand or edited since it was installed, so its drift check cannot work.",
        state: "unstamped",
        evidence: [`.orca/setup: unstamped (${setup.lines} lines)`],
      };
    case "drifted":
      return {
        ...base,
        title: `The setup script drifted from the repository: ${setup.changed.join(", ") || "its sources"}`,
        cause:
          "What .orca/setup was derived from changed on the trunk since, so it may no longer provision a worktree.",
        state: `drifted:${setup.current}`,
        evidence: setup.changed.map((source) => `${source}: changed`),
      };
  }
}

function lockIssue(lock: LegacyLock): LiveIssue {
  return {
    id: `lock:${lock.objective}:${lock.name}`,
    level: "warning",
    title: `A lock of an older Orca build holds ${lock.objective} (${lock.name})`,
    cause:
      "The lock has no record of its owner, as an older Orca build wrote them. This Orca never takes such a lock, so what it guards is refused.",
    state: "legacy",
    fix: "manual",
    advice: `Once no Pi with an older Orca runs on this repository, remove the directory ${lock.directory}`,
    evidence: [`${lock.directory}: no owner.json`],
  };
}

/** The live issues `facts` come to: what blocks a build first. */
export function liveIssues(facts: LiveFacts): LiveIssue[] {
  const issues = [
    checksIssue(facts.checks),
    setupIssue(facts.setup),
    ...facts.locks.map(lockIssue),
  ].filter((issue) => issue !== undefined);
  return [
    ...issues.filter((issue) => issue.level === "blocking"),
    ...issues.filter((issue) => issue.level === "warning"),
  ];
}
