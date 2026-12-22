import * as fs from "node:fs";
import * as path from "node:path";
import { withLock } from "../execution/api.ts";

/** Base names only: no path separators and no leading dot. */
const FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The settings file a caller-named definition resolves to: `file` under
 * `directory` when one is given, else under the project-scoped
 * `<cwd>/.pi/settings/`. Invalid names throw rather than being sanitized, so
 * two callers can never collide through sanitization.
 */
export function settingsFilePath(
  cwd: string,
  file: string,
  directory?: string,
): string {
  if (!FILE_NAME_PATTERN.test(file)) {
    throw new Error(
      `invalid settings file name "${file}": must match ${FILE_NAME_PATTERN} (no path separators, no leading dot)`,
    );
  }
  const name = file.endsWith(".json") ? file : `${file}.json`;
  return path.join(directory ?? path.join(cwd, ".pi", "settings"), name);
}

/** ENOENT and ENOTDIR both mean no settings file exists at that path. */
function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * The file's contents, or `undefined` when no file exists there. Any other
 * read failure (permissions, a directory in the file's place, I/O) throws:
 * an unreadable file is not an empty one, and treating it as empty would let
 * `changeSettings` replace settings it could not read.
 */
function readSettingsFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * The string entries stored in `filePath`. A missing, unparseable, or
 * non-object file reads as `{}`, and non-string values are dropped — the file
 * is user-editable, so nothing about its shape is assumed. A file that exists
 * but cannot be read throws.
 */
export function readSettings(filePath: string): Record<string, string> {
  const contents = readSettingsFile(filePath);
  if (contents === undefined) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {};
  }

  const stringEntries = Object.entries(parsed).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  // `Object.fromEntries` defines own properties, so a stored "__proto__" key
  // survives instead of being swallowed by Object.prototype's setter.
  return Object.fromEntries(stringEntries);
}

let tempFileCounter = 0;

/**
 * Writes what `change` makes of the stored settings, several keys in one
 * rewrite: all of them land, or none. The file's lock is held from the read to
 * the write, so of two processes neither loses what the other wrote. `change`
 * may throw, and then nothing is written.
 *
 * The settings directory is created on first write. The replacement lands via
 * a same-directory temp file plus rename, so a reader sees either the previous
 * file or the new one, never a truncated one. Keys the caller does not declare
 * are read back and preserved.
 *
 * The store is schema-blind: it validates neither key nor value. Any fs
 * failure propagates — including a failure to read the file back, so an
 * unreadable file is never replaced by one holding only the new keys. Callers
 * decide what a failed write means.
 */
export function changeSettings(
  filePath: string,
  change: (
    stored: Record<string, string>,
  ) => ReadonlyArray<readonly [string, string]>,
): void {
  const busy = `${filePath} is being written by another process. Try again.`;
  withLock(`${filePath}.lock`, busy, () => {
    const stored = readSettings(filePath);
    // Appending the entries rather than assigning keeps "__proto__" writable; the
    // later entry wins, so an existing value for a key is replaced.
    const settings = Object.fromEntries([
      ...Object.entries(stored),
      ...change(stored),
    ]);

    // Not a `*.json` name, so a concurrent reader never picks it up.
    const tempFile = `${filePath}.${process.pid}.${tempFileCounter++}.tmp`;
    try {
      fs.writeFileSync(
        tempFile,
        `${JSON.stringify(settings, null, 2)}\n`,
        "utf8",
      );
      fs.renameSync(tempFile, filePath);
    } catch (error) {
      fs.rmSync(tempFile, { force: true });
      throw error;
    }
  });
}
