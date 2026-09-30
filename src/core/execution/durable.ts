import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ManualRecovery } from "./recovery.ts";

/** Local filesystems only: successful return means file and directory fsync completed. */
export function syncDirectory(dir: string): void {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Flush every newly created ancestor, including the parent that links it. */
export function durableDirectory(directory: string): void {
  const created = fs.mkdirSync(directory, { recursive: true });
  if (created === undefined) return;
  const stop = path.dirname(path.resolve(created));
  let current = path.resolve(directory);
  for (;;) {
    syncDirectory(current);
    if (current === stop) break;
    current = path.dirname(current);
  }
}

/** The filesystem calls an append can fail in; tests substitute failing ones. */
export interface AppendIo {
  write(fd: number, data: Buffer): void;
  fsync(fd: number): void;
  syncDirectory(dir: string): void;
}
const nodeIo: AppendIo = {
  write: (fd, data) => fs.writeFileSync(fd, data),
  fsync: (fd) => fs.fsyncSync(fd),
  syncDirectory,
};

/** Files whose rollback failed: their content is unknown, so they take no more appends. */
const poisoned = new Set<string>();

/**
 * Puts `file` back to its first `before` bytes, or removes it when it did not
 * exist. The prefix is written to a new file renamed over the old one, so a
 * reader caching by inode re-parses instead of trusting an offset.
 */
function restore(file: string, before: number | undefined, io: AppendIo): void {
  const dir = path.dirname(file);
  if (before === undefined) {
    fs.rmSync(file, { force: true });
    io.syncDirectory(dir);
    return;
  }
  const prefix = Buffer.alloc(before);
  const source = fs.openSync(file, "r");
  try {
    let read = 0;
    while (read < before) {
      const count = fs.readSync(source, prefix, read, before - read, read);
      if (count === 0) throw new Error(`${file} shrank during rollback`);
      read += count;
    }
  } finally {
    fs.closeSync(source);
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      io.write(fd, prefix);
      io.fsync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  io.syncDirectory(dir);
}

/** Where `file`'s complete lines end, when its last byte is not a newline. */
function tornEnd(file: string, size: number): number | undefined {
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.alloc(Math.min(size, 64 * 1024));
    let end = size;
    let first = true;
    while (end > 0) {
      const start = Math.max(0, end - chunk.length);
      const length = end - start;
      fs.readSync(fd, chunk, 0, length, start);
      if (first && chunk[length - 1] === 0x0a) return undefined;
      first = false;
      const newline = chunk.subarray(0, length).lastIndexOf(0x0a);
      if (newline >= 0) return start + newline + 1;
      end = start;
    }
    return 0;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Keeps a torn tail's bytes in `<file>.torn-<utc>`, then cuts the file back
 * to its complete lines on a new inode, as a rollback would have.
 */
function repairTorn(file: string, end: number, io: AppendIo): void {
  const stamp = new Date().toISOString().replace(/[-:.]/g, "");
  const copy = `${file}.torn-${stamp}`;
  fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
  const fd = fs.openSync(copy, "r");
  try {
    io.fsync(fd);
  } finally {
    fs.closeSync(fd);
  }
  restore(file, end, io);
}

/**
 * `durableAppend` over substitutable I/O. A torn tail an earlier append left
 * (the process crashed mid-write, or the append threw) was never
 * acknowledged: it is kept in a `.torn-<utc>` copy and cut off first. A
 * failed write, file fsync, or directory fsync restores the file to its
 * length before the append, so the next line is never glued onto a torn one,
 * then rethrows. A failed restore poisons the file for this process: every
 * later append to it throws `ManualRecovery`.
 */
export function appendWith(
  io: AppendIo,
): (file: string, value: unknown) => void {
  return (file, value) => {
    const key = path.resolve(file);
    if (poisoned.has(key))
      throw new ManualRecovery(
        `journal ${file} is unwritable after a failed rollback`,
      );
    const line = Buffer.from(`${JSON.stringify(value)}\n`);
    let before: number | undefined;
    try {
      before = fs.statSync(file).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (before !== undefined && before > 0) {
      const end = tornEnd(file, before);
      if (end !== undefined) {
        repairTorn(file, end, io);
        before = end;
      }
    }
    const fd = fs.openSync(file, "a", 0o600);
    try {
      try {
        io.write(fd, line);
        io.fsync(fd);
      } finally {
        fs.closeSync(fd);
      }
      io.syncDirectory(path.dirname(file));
    } catch (error) {
      try {
        restore(file, before, io);
      } catch (restoreError) {
        poisoned.add(key);
        throw new ManualRecovery(
          `journal ${file} is unwritable after a failed rollback: append failed with ${String(error)}; rollback failed with ${String(restoreError)}`,
        );
      }
      throw error;
    }
  };
}

/**
 * Appends one JSON line and makes it durable, or leaves the file as it was.
 * Assumes a single writer per file, which every journal has (its lock's
 * holder): a concurrent append could land between the failure and its
 * rollback and be cut off, or be taken for a torn tail.
 */
export const durableAppend = appendWith(nodeIo);

/**
 * A partial final line is an interrupted append, not a corrupt complete
 * record: it is left out of `records`, and the next append cuts it off.
 */
export function readDurableLines(file: string): {
  records: unknown[];
  truncated: boolean;
} {
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split("\n");
  const tail = lines.pop();
  return {
    records: lines.map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`corrupt journal ${file}:${index + 1}`);
      }
    }),
    truncated: tail !== "",
  };
}
