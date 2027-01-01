import * as fs from "node:fs";
import { errorMessage } from "../../core/notice/api.ts";
import {
  checksFile,
  checksOf,
  checksRecord,
  checksSnapshot,
  parseChecks,
  readChecks,
  toCommand,
} from "./checks.ts";
import {
  holds,
  type Installed,
  keepReplaced,
  ownSetup,
  pruneReplaced,
  recordInstalled,
} from "./installed.ts";
import { type EndedCheck, isEnded } from "./objective.ts";
import { SETUP_HELD } from "./refusals.ts";
import { atomicText, type Repository } from "./store.ts";

/** What came of the checks that a plan ended, in the repository's own list. */
export type RetiredChecks =
  /**
   * They went from it; `copy` is the list from before. `held` is why the lock
   * of the setup was not let go of after that.
   */
  | { ids: string[]; copy: string; held?: string }
  /** The list was left as it is, and why: as far as it reads, they are in it still. */
  | { ids: string[]; kept: string };

/** The text of a checks file without the checks `ids`, as it is otherwise. */
function without(text: string, ids: readonly string[]): string {
  const read = parseChecks(text);
  if (read.state !== "valid") return text;
  const checks = read.file.checks.filter(({ id }) => !ids.includes(id));
  return `${JSON.stringify({ ...read.file, checks }, null, 2)}\n`;
}

/**
 * Orca's record of the list, once the checks `ids` are taken off it: of them it
 * says nothing more, so that they are missed by nobody as an edit of the user's,
 * and every edit that is one still shows.
 */
function recordWithout(
  { stamped, proposed, checks, ...rest }: Installed,
  ids: readonly string[],
): Installed {
  const left = ({ id }: { id: string }) => !ids.includes(id);
  return {
    ...rest,
    stamped: without(stamped, ids),
    ...(proposed === undefined ? {} : { proposed: without(proposed, ids) }),
    ...(checks
      ? {
          checks: {
            added: checks.added.filter(left),
            removed: checks.removed.filter(left),
            changed: checks.changed.filter(({ to }) => left(to)),
          },
        }
      : {}),
  };
}

const unread = (reason: string) => `.orca/checks.json does not read: ${reason}`;

/** The ids of those that `ended` and that the repository's list has still, or why that cannot be told. */
export function stillListed(
  { root }: Repository,
  ended: readonly EndedCheck[],
): { ids: string[] } | { unread: string } {
  const read = readChecks(root);
  if (read.state === "invalid") return { unread: unread(read.reason) };
  const over = checksOf(read).filter((c) => isEnded(ended, toCommand(c)));
  return { ids: over.map(({ id }) => id) };
}

/**
 * Takes the checks that `ended` off the repository's list, by their id and by
 * what they ran, so that one which somebody has run something else since stays.
 * It runs nothing, and leaves the provenance to the letter: what the list was
 * made from is as old as it was. As an install it owns the setup, keeps what it
 * replaces, and looks last whether that is still there. Undefined when the list
 * has none of them, or there is none; it never throws.
 */
export async function retireChecks(
  repo: Repository,
  ended: readonly EndedCheck[],
  /** Throws when they may have ended no more. Asked with the setup held, so that no list made since is taken for the old one. */
  assertEnded: () => Promise<void>,
): Promise<RetiredChecks | undefined> {
  if (!ended.length) return undefined;
  const { root } = repo;
  const file = checksFile(root);
  const look = () => {
    const { read, text } = checksSnapshot(root);
    if (read.state === "invalid") throw new Error(unread(read.reason));
    if (read.state === "absent" || text === null) return undefined;
    const over = read.file.checks.filter((c) => isEnded(ended, toCommand(c)));
    const ids = over.map(({ id }) => id);
    return ids.length ? { ids, text, checks: read.file } : undefined;
  };
  let ids = [...new Set(ended.map(({ check }) => check))];
  let taken: { ids: string[]; copy: string } | undefined;
  try {
    const before = look();
    if (!before) return undefined;
    ids = before.ids;
    const owner = ownSetup(repo, SETUP_HELD);
    try {
      await assertEnded();
      const found = look();
      if (!found) return undefined;
      const { text, checks } = found;
      ids = found.ids;
      if (!holds(file, text))
        throw new Error(".orca/checks.json is a link, or no plain text");
      const record = checksRecord(root, checks);
      const copy = keepReplaced(root, "checks", file);
      try {
        await recordInstalled(
          root,
          "checks",
          // Of a list that had no record nothing is known afterwards either.
          () => record && recordWithout(record, ids),
          async (placing, placed) => {
            const next = without(text, ids);
            atomicText(
              file,
              next,
              () => {
                placing(next);
                if (!holds(file, text))
                  throw new Error(".orca/checks.json was written to meanwhile");
              },
              placed,
            );
          },
        );
      } catch (error) {
        fs.rmSync(copy, { force: true });
        throw error;
      }
      taken = { ids, copy };
      pruneReplaced(root, "checks", copy);
    } finally {
      owner.release();
    }
    return taken;
  } catch (error) {
    // They went, whatever failed after that.
    const why = errorMessage(error);
    return taken ? { ...taken, held: why } : { ids, kept: why };
  }
}
