import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { durableAppend, durableDirectory, syncDirectory } from "./durable.ts";

export class ManualRecovery extends Error {
  constructor(message: string) {
    super(`manual recovery required: ${message}`);
    this.name = "ManualRecovery";
  }
}

export interface Ownership {
  readonly directory: string;
  readonly token: string;
  record(event: unknown): void;
  /** Call only after all callbacks and child process groups are drained. */
  release(): void;
}

/**
 * Exclusive, durable mkdir lock. Never steals an existing lock, even if its PID
 * is absent or its journal says completed. Host/PID/token are diagnostic evidence,
 * not a fencing mechanism. An operator must establish quiescence before removing
 * a stale lock. This deliberately favors manual recovery over unsafe takeover.
 */
export function acquireOwnership(directory: string): Ownership {
  durableDirectory(path.dirname(directory));
  try {
    fs.mkdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ManualRecovery(
        `ownership exists at ${directory}; prove the prior owner and all its children stopped`,
      );
    }
    throw error;
  }
  syncDirectory(path.dirname(directory));
  const token = randomUUID();
  const file = path.join(directory, "owner.jsonl");
  durableAppend(file, {
    type: "owner",
    token,
    pid: process.pid,
    host: os.hostname(),
    startedAt: new Date().toISOString(),
  });
  let released = false;
  return {
    directory,
    token,
    record(event) {
      if (released) throw new Error("ownership released");
      durableAppend(file, event);
    },
    release() {
      if (released) return;
      durableAppend(file, { type: "drained", token });
      fs.unlinkSync(file);
      fs.rmdirSync(directory);
      syncDirectory(path.dirname(directory));
      released = true;
    },
  };
}
