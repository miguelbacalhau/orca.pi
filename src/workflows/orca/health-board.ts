import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../../core/execution/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import { setupFile } from "../../core/provision/api.ts";
import { repositoryKey } from "../../session/agents/api.ts";
import { checksFile } from "./checks.ts";
import {
  isLiveId,
  type LiveFacts,
  liveIssues,
  readLiveFacts,
} from "./health-live.ts";
import {
  healthDir,
  improvementsDir,
  insideCheckout,
  outsideHealthDir,
  readRecords,
  settleMarks,
} from "./health-store.ts";
import { type HealthListing, listHealth } from "./health-view.ts";
import { type Repository, repository } from "./store.ts";

/**
 * Where a session's health is, and the list read from there. The records
 * are read from disk each time; the live issues ask git, so whoever reads
 * often hands in the facts it has (`Board.facts`) and has them read anew
 * only when something says they may have changed (`liveStamp`).
 */

export interface HealthPlace {
  /** The health directory of where this session works. */
  dir: string;
  /** Where the entries about Orca are; `dir` when the home is a checkout. */
  improvements: string;
  /** The repository, in a bare layout: only there are live issues. */
  repo?: Repository;
}

/** Where the health of the directory `cwd` is kept, with `home` the user's. */
export async function healthPlace(
  exec: Exec,
  cwd: string,
  home: string,
): Promise<HealthPlace> {
  let dir: string;
  let repo: Repository | undefined;
  try {
    repo = await repository(exec, cwd);
    dir = healthDir(repo.storage);
  } catch {
    // No bare layout, so no `.orca/pi`: under the home, by the repository's own place.
    dir = outsideHealthDir(home, repositoryKey() ?? path.resolve(cwd));
    if (insideCheckout(dir))
      throw new Error(`No place for health outside a checkout: ${dir}`);
  }
  return {
    dir,
    // A home that is a checkout keeps Orca's entries with the project's.
    improvements: insideCheckout(improvementsDir(home))
      ? dir
      : improvementsDir(home),
    ...(repo ? { repo } : {}),
  };
}

export interface Board {
  listing: HealthListing;
  /** The facts the live issues came from; undefined outside a repository, or when they could not be read. */
  facts?: LiveFacts;
  /** Why the live issues could not be worked out. */
  failed?: string;
  /** When the facts were looked at, by whoever read them. */
  seen: Date;
}

/**
 * Reads the list of `place`. With `facts` the live issues come from those
 * and git is not asked; without, they are read, and the marks of live
 * issues that are gone are removed.
 */
export async function readBoard(
  exec: Exec,
  place: HealthPlace,
  facts?: LiveFacts,
): Promise<Board> {
  let failed: string | undefined;
  const asOf = new Date();
  if (facts === undefined && place.repo) {
    try {
      facts = await readLiveFacts(exec, place.repo);
      settleMarks(
        place.dir,
        new Set(liveIssues(facts).map((issue) => issue.id)),
        isLiveId,
        asOf,
      );
    } catch (error) {
      failed = errorMessage(error);
    }
  }
  const listing = listHealth({
    live: facts ? liveIssues(facts) : [],
    project: { dir: place.dir, records: readRecords(place.dir) },
    ...(place.improvements === place.dir
      ? {}
      : {
          orca: {
            dir: place.improvements,
            records: readRecords(place.improvements),
          },
        }),
  });
  return {
    listing,
    seen: asOf,
    ...(facts ? { facts } : {}),
    ...(failed === undefined ? {} : { failed }),
  };
}

const stat = (file: string): string => {
  try {
    const { mtimeMs, ino, size } = fs.statSync(file);
    return `${mtimeMs}:${ino}:${size}`;
  } catch {
    return "-";
  }
};

/** What changes when a record of `place` was written. A few stats, no read. */
export function recordStamp(place: HealthPlace): string {
  return [...new Set([place.dir, place.improvements])]
    .flatMap((dir) =>
      ["signals", "entries", "marks"].map((folder) =>
        stat(path.join(dir, folder)),
      ),
    )
    .join("|");
}
/**
 * What changes when `.orca/setup` or `.orca/checks.json` was written: the
 * one thing a look every second can know of the live issues without asking
 * git. A trunk that moved is seen by whoever reads the facts next.
 */
export function liveStamp(place: HealthPlace): string {
  if (!place.repo) return "";
  return `${stat(setupFile(place.repo.root))}|${stat(checksFile(place.repo.root))}`;
}
