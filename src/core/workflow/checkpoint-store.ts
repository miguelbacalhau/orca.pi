import * as fs from "node:fs";
import * as path from "node:path";
import { durableAppend, readDurableLines } from "../execution/api.ts";
import type { Checkpoint, CheckpointStore } from "./checkpoints.ts";

/** The authoritative lineage ledger is shared by every successor journal. */
export function journalCheckpointStore(
  file: string,
  mirror?: (checkpoint: Checkpoint) => void,
): CheckpointStore {
  return {
    read() {
      if (!fs.existsSync(file)) return [];
      const { records, truncated } = readDurableLines(file);
      if (truncated) {
        // The incomplete append was never acknowledged. Keep its bytes for diagnosis
        // and continue in a repaired file while holding exclusive lineage ownership.
        fs.copyFileSync(file, `${file}.truncated`);
        const fd = fs.openSync(file, "r+");
        try {
          const text = fs.readFileSync(file);
          fs.ftruncateSync(fd, text.lastIndexOf(10) + 1);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      }
      return records;
    },
    write(checkpoint) {
      durableAppend(file, checkpoint);
      mirror?.(checkpoint);
    },
  };
}

export interface Lineage {
  id: string;
  directory: string;
}

/** Read only the lineage locator before acquiring ownership; no checkpoints execute here. */
export function resumedLineage(journalFile: string): Lineage {
  const { records } = readDurableLines(journalFile);
  const header = records[0] as
    | { type?: unknown; lineage?: Partial<Lineage> }
    | undefined;
  if (
    header?.type !== "run_start" ||
    typeof header.lineage?.id !== "string" ||
    typeof header.lineage.directory !== "string"
  )
    throw new Error("previous journal has no valid execution lineage");
  const { id, directory } = header.lineage;
  if (
    !/^[a-zA-Z0-9-]+$/.test(id) ||
    !path.isAbsolute(directory) ||
    path.basename(directory) !== id
  )
    throw new Error("malformed lineage locator");
  return { id, directory: fs.realpathSync(directory) };
}
