import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../../core/execution/api.ts";

/** Which Orca a process runs: the checkout its code was loaded from. */
export interface RunningVersion {
  /** The package's directory, by real path. */
  root: string;
  /** `version` of its `package.json`, when that reads. */
  release?: string;
  /** The short commit its checkout is at; none when it is no checkout, or git did not say. */
  commit?: string;
  /** The day of that commit, as `YYYY-MM-DD`. */
  date?: string;
  /** Whether tracked files differ from that commit. */
  dirty: boolean;
}

/** Longest any one git call of a read may take: it never holds a start back. */
const TIMEOUT_MS = 5000;

const real = (dir: string): string => {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
};

/**
 * Reads which Orca lies in `root`. Pi's package manager installs a clone and
 * a developer runs a worktree, so git says it; a copy without git, or one
 * that merely lies inside somebody else's repository, has its release only.
 * It never throws: what cannot be read is left out.
 */
export async function readVersion(
  exec: Exec,
  root: string,
): Promise<RunningVersion> {
  const dir = real(root);
  const version: RunningVersion = { root: dir, dirty: false };
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    ) as { version?: unknown };
    if (typeof manifest.version === "string" && manifest.version)
      version.release = manifest.version;
  } catch {
    // No manifest: the commit alone says it.
  }
  const git = async (...args: string[]): Promise<string | undefined> => {
    try {
      const result = await exec.exec("git", ["-C", dir, ...args], {
        timeout: TIMEOUT_MS,
      });
      return result.code === 0 ? result.stdout : undefined;
    } catch {
      return undefined;
    }
  };
  const top = (await git("rev-parse", "--show-toplevel"))?.trim();
  if (!top || real(top) !== dir) return version;
  const [head, changed] = await Promise.all([
    // Whatever the user configured, the answer is two lines of this shape.
    git("log", "-1", "--no-show-signature", "--abbrev=7", "--format=%h%n%cs"),
    git("status", "--porcelain", "--untracked-files=no"),
  ]);
  const [commit, date] = (head ?? "").trim().split("\n");
  if (!commit) return version;
  version.commit = commit;
  if (date) version.date = date;
  // A status that did not read is no proof of a clean checkout, nor of a
  // changed one: the commit stands unmarked.
  version.dirty = Boolean(changed?.trim());
  return version;
}

/** The few characters a status line has room for: `1a2b3c4`, `1a2b3c4+`, `0.1.1`. */
export function versionLabel(version: RunningVersion): string {
  if (version.commit) return `${version.commit}${version.dirty ? "+" : ""}`;
  return version.release ?? "unknown";
}

/** Which one it is, for a sentence: `110263d of 2026-12-25`. */
export function versionSays(version: RunningVersion): string {
  return version.commit
    ? `${version.commit}${version.date ? ` of ${version.date}` : ""}${version.dirty ? ", with uncommitted changes" : ""}`
    : // No checkout, or one whose git did not answer: which, nobody knows.
      `${version.release ?? "unknown version"}, commit unknown`;
}

/** The whole of it in one line, for a report. */
export function describeVersion(version: RunningVersion): string {
  return `Orca: ${versionSays(version)} (${version.root})`;
}

/** The same for the last row of a mode's `?` screen, which is no finding: `Orca 110263d of 2026-12-25 · /path`. */
export function versionLine(version: RunningVersion): string {
  return `Orca ${versionSays(version)} · ${version.root}`;
}

/**
 * Whether the Orca of `version` holds `commit` in its history: what was seen
 * on that commit was seen on an older Orca. False wherever git does not say
 * so, as for a commit it does not know.
 */
export async function hasCommit(
  exec: Exec,
  version: RunningVersion,
  commit: string,
): Promise<boolean> {
  if (!version.commit || !/^[0-9a-f]{7,40}$/.test(commit)) return false;
  try {
    const result = await exec.exec(
      "git",
      // The commit that runs, not the checkout's HEAD, which an update moved since.
      [
        "-C",
        version.root,
        "merge-base",
        "--is-ancestor",
        commit,
        version.commit,
      ],
      { timeout: TIMEOUT_MS },
    );
    return result.code === 0;
  } catch {
    return false;
  }
}
