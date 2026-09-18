import * as fs from "node:fs";
import * as path from "node:path";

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

export function durableAppend(file: string, value: unknown): void {
  const line = `${JSON.stringify(value)}\n`;
  const fd = fs.openSync(file, "a", 0o600);
  try {
    fs.writeFileSync(fd, line);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  syncDirectory(path.dirname(file));
}

/** A partial final line is an interrupted append, not a corrupt complete record. */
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
