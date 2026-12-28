import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { Exec } from "../../core/execution/api.ts";
import {
  type SetupStatus,
  setupFile,
  setupStatus,
  splitSetup,
  stampedAlike,
} from "../../core/provision/api.ts";
import { storageOf, writeJson } from "./store.ts";

/**
 * What Orca itself put in the place of `.orca/setup` and `.orca/checks.json`:
 * a record of each beside the doctor's others, by which an edit of the user's
 * is told from what Orca wrote. Others write the two files too (the Claude
 * orca plugin, an older Orca, the user), so a record says something only of
 * the file whose provenance is the one it was written with. Of any other
 * file nothing is known, which is never to be read as "no edits".
 */

/** The version of the records: one of another is not read, and nothing is known. */
export const INSTALLED_VERSION = 1;

const installedSchema = Type.Object(
  {
    version: Type.Literal(INSTALLED_VERSION),
    /** The whole file as Orca wrote it last, which is what was tested. */
    stamped: Type.String(),
    /**
     * The whole file as Orca last installed it from a proposal: the baseline
     * of the user's edits. A file that was tested again and kept has another
     * provenance than this. Absent when nobody knows it any more.
     */
    proposed: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type Installed = Omit<Static<typeof installedSchema>, "version">;

/** The two files a record is kept of. */
export type InstalledFile = "setup" | "checks";

const recordFile = (root: string, which: InstalledFile): string =>
  path.join(storageOf(root), "doctor", `installed-${which}.json`);

/** The record of `which`; undefined when there is none that this Orca reads. Never throws. */
export function readInstalled(
  root: string,
  which: InstalledFile,
): Installed | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(recordFile(root, which), "utf8"));
    if (!Check(installedSchema, value)) return undefined;
    const { version: _version, ...record } = value;
    return record;
  } catch {
    return undefined;
  }
}

/**
 * Runs `put`, which puts `which` in its place, and keeps the record of what
 * was put there, as `record` makes it from the file's text. `put` calls
 * `placing` right before that, with nothing awaited between: the record from
 * before goes then, so that whatever cuts this off leaves a file of which
 * nothing is known, and none that reads as edited by hand. Where nothing was
 * put in place the record is as it was. One that cannot be written is
 * none: the file is installed all the same.
 */
export async function recordInstalled<T>(
  root: string,
  which: InstalledFile,
  record: (text: string) => Installed,
  put: (placing: (text: string) => void) => Promise<T>,
): Promise<T> {
  const file = recordFile(root, which);
  let before: Installed | undefined;
  let placed: string | undefined;
  const write = (value: Installed) => {
    try {
      writeJson(file, { version: INSTALLED_VERSION, ...value });
    } catch {
      // Without a record nothing is known of the file, which is true.
    }
  };
  try {
    const result = await put((text) => {
      before = readInstalled(root, which);
      fs.rmSync(file, { force: true });
      placed = text;
    });
    if (placed !== undefined) write(record(placed));
    return result;
  } catch (error) {
    if (before) write(before);
    throw error;
  }
}

/** `setupStatus` of `root`, which knows by the record whether the script was edited since it was tested. */
export function installedSetup(
  exec: Exec,
  root: string,
  trunk?: string,
): Promise<SetupStatus> {
  return setupStatus(exec, root, trunk, readInstalled(root, "setup")?.stamped);
}

/**
 * The body Orca last proposed for the installed script `text`, against which
 * the user's edits are told; undefined when that is not known.
 */
export function proposedBody(root: string, text: string): string | undefined {
  const record = readInstalled(root, "setup");
  return record?.proposed !== undefined && stampedAlike(text, record.stamped)
    ? splitSetup(record.proposed).body
    : undefined;
}

/** The installed script as it is, or null when there is none. */
export function readSetup(root: string): string | null {
  try {
    return fs.readFileSync(setupFile(root), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
