import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import {
  acquireOwnership,
  type Exec,
  OwnershipUnavailable,
} from "../../core/execution/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import {
  type SetupStatus,
  setupFile,
  setupStatus,
  stampedAlike,
} from "../../core/provision/api.ts";
import { checksFile } from "./checks.ts";
import { repoCheckSchema } from "./contracts.ts";
import { type Repository, recovering, storageOf, writeJson } from "./store.ts";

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
    /**
     * What the user had changed before `proposed` was, and it left as they
     * have it: in the lines of the script, or in the checks. No difference
     * between the texts shows it any more.
     */
    lines: Type.Optional(
      Type.Array(
        Type.Object(
          {
            line: Type.String(),
            /** How many more of it they have than Orca proposed: less than none for one they removed. */
            by: Type.Integer(),
          },
          { additionalProperties: false },
        ),
      ),
    ),
    checks: Type.Optional(
      Type.Object(
        {
          added: Type.Array(repoCheckSchema),
          removed: Type.Array(repoCheckSchema),
          changed: Type.Array(
            Type.Object(
              { from: repoCheckSchema, to: repoCheckSchema },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type Installed = Omit<Static<typeof installedSchema>, "version">;
export type LineEdits = NonNullable<Installed["lines"]>;

/** The two files a record is kept of. */
export type InstalledFile = "setup" | "checks";

/** Where `which` is installed. */
export const installedFile = (root: string, which: InstalledFile): string =>
  which === "setup" ? setupFile(root) : checksFile(root);

const recordFile = (root: string, which: InstalledFile): string =>
  path.join(storageOf(root), "doctor", `installed-${which}.json`);

/**
 * Owns the setup of `repo`, as whatever works it out or writes one of the two
 * files does. Throws with `refusal` while another does. Where that one is dead
 * it says when to try again, and a lock that an older Orca left, or that does
 * not say whose it is, speaks for itself: waiting does not help there.
 */
export function ownSetup(
  repo: Repository,
  refusal: string,
): ReturnType<typeof acquireOwnership> {
  const directory = path.join(repo.storage, "doctor");
  fs.mkdirSync(directory, { recursive: true });
  const lock = path.join(directory, "owner");
  try {
    return acquireOwnership(lock);
  } catch (error) {
    if (!(error instanceof OwnershipUnavailable) || !error.probe.owner)
      throw error;
    throw new Error(
      recovering(lock, "the setup of this repository") ?? refusal,
    );
  }
}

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
 * `placing` right before that, with nothing between the two but the last look
 * at what is replaced: the record from before goes then, so that whatever
 * cuts this off leaves a file of which nothing is known, and none that reads
 * as edited by hand. Without one from `record` it stays so. Where nothing was put in place it throws, and the record
 * is as it was. Once `put` has called `placed` the file is installed, whatever
 * fails after that, and also when no record can be written.
 */
export async function recordInstalled(
  root: string,
  which: InstalledFile,
  record: (text: string) => Installed | undefined,
  put: (
    placing: (text: string) => void,
    placed: () => void,
  ) => Promise<unknown>,
): Promise<void> {
  const file = recordFile(root, which);
  let before: Installed | undefined;
  let placed: string | undefined;
  let there = false;
  const write = (value: Installed) => {
    try {
      writeJson(file, { version: INSTALLED_VERSION, ...value });
    } catch {
      // Without a record nothing is known of the file, which is true.
    }
  };
  try {
    await put(
      (text) => {
        before = readInstalled(root, which);
        fs.rmSync(file, { force: true });
        placed = text;
      },
      () => {
        there = true;
      },
    );
  } catch (error) {
    if (!there) {
      if (before) write(before);
      throw error;
    }
  }
  const after = placed === undefined ? undefined : record(placed);
  if (after) write(after);
}

/** `setupStatus` of `root`, which knows by the record whether the script was edited since it was tested. */
export function installedSetup(
  exec: Exec,
  root: string,
  trunk?: string,
): Promise<SetupStatus> {
  return setupStatus(exec, root, trunk, readInstalled(root, "setup")?.stamped);
}

/** The record of the installed script `text`; undefined when it is of another. */
export function setupRecord(root: string, text: string): Installed | undefined {
  const record = readInstalled(root, "setup");
  return record && stampedAlike(text, record.stamped) ? record : undefined;
}

/** What `file` holds, or null when it is not there. */
export function textOf(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Whether `file` holds `text` to the byte and is no link. What does not come
 * back as the bytes it was read from is not, so only a file of which this is
 * true can be written again with nothing lost.
 */
export function holds(file: string, text: string): boolean {
  try {
    return (
      fs.lstatSync(file).isFile() &&
      fs.readFileSync(file).equals(Buffer.from(text))
    );
  } catch {
    return false;
  }
}

/** How many replaced files of each kind are kept. */
export const REPLACED_KEPT = 10;

/** The directory of the files that an install replaced. */
export const replacedDirectory = (root: string): string =>
  path.join(storageOf(root), "doctor", "replaced");

/**
 * Copies the installed file at `file` to where the replaced ones are kept,
 * for before another is put in its place, and returns the copy. It throws
 * when there is no copy, so that nothing is replaced then.
 */
export function keepReplaced(
  root: string,
  which: InstalledFile,
  file: string,
): string {
  const directory = replacedDirectory(root);
  const at = new Date().toISOString().replace(/[-:Z]/g, "").replace("T", "-");
  const name = `${which}-${at}-${randomUUID().slice(0, 8)}${path.extname(file)}`;
  const copy = path.join(directory, name);
  try {
    fs.mkdirSync(directory, { recursive: true });
    fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    throw new Error(
      `the installed ${which === "setup" ? "setup script" : "checks"} could not be copied to ${directory} first (${errorMessage(error)})`,
    );
  }
  return copy;
}

/** Of the replaced files of a kind the newest `REPLACED_KEPT` stay, for once `copy` is one of them. */
export function pruneReplaced(
  root: string,
  which: InstalledFile,
  copy: string,
): void {
  const directory = replacedDirectory(root);
  try {
    // By their names, which begin with when. The one just made stays
    // whatever the clock says.
    const older = fs
      .readdirSync(directory)
      .filter(
        (one) => one.startsWith(`${which}-`) && one !== path.basename(copy),
      )
      .sort()
      .reverse();
    for (const one of older.slice(REPLACED_KEPT - 1))
      fs.rmSync(path.join(directory, one), { force: true });
  } catch {
    // One too many is no harm.
  }
}
