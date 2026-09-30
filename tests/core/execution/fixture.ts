import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { STALE_MS } from "../../../src/core/execution/api.ts";
import { bootId, ownStart } from "../../../src/core/execution/identity.ts";

/** A pid that existed and is gone. */
export async function deadPid(): Promise<number> {
  const child = spawn("/usr/bin/true");
  await new Promise((resolve) => child.on("close", resolve));
  return child.pid as number;
}

/**
 * Plants a v2 lock at `dir` whose beat is `age` ms old: by default a crashed
 * owner's, stale past the threshold. Returns its token.
 */
export function plantLock(
  dir: string,
  owner: Partial<{
    token: string;
    pid: number;
    start: string | null;
    boot: string | null;
  }> = {},
  age = STALE_MS + 5000,
): string {
  const token = owner.token ?? randomUUID();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "owner.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      v: 2,
      token,
      pid: owner.pid ?? process.pid,
      start: owner.start === undefined ? ownStart() : owner.start,
      boot: owner.boot === undefined ? bootId() : owner.boot,
      host: os.hostname(),
      at: new Date().toISOString(),
    }),
  );
  const at = new Date(Date.now() - age);
  fs.utimesSync(file, at, at);
  return token;
}

/** Plants the lock an older build left: a directory holding `owner.jsonl`. */
export function plantLegacyLock(
  dir: string,
  owner: { token?: string; pid?: number } = {},
): string {
  const token = owner.token ?? randomUUID();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "owner.jsonl"),
    `${JSON.stringify({ type: "owner", token, pid: owner.pid ?? 999_999, host: os.hostname() })}\n`,
  );
  return token;
}
