import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import notedShells, {
  SHELLS_VARIABLE,
} from "../../../../src/core/subagents/harness/pi-shells.ts";

afterEach(() => vi.unstubAllEnvs());

it("writes down every process a pi child starts, for whoever ends what is left of them", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shells-"));
  const file = path.join(dir, "started");
  vi.stubEnv(SHELLS_VARIABLE, file);
  notedShells();
  // Not for whatever it starts in turn.
  expect(process.env[SHELLS_VARIABLE]).toBeUndefined();
  const child = spawn("/bin/sh", ["-c", "exit 0"], { detached: true });
  await once(child, "close");
  const [pid, at] = fs.readFileSync(file, "utf8").trim().split(" ").map(Number);
  expect(pid).toBe(child.pid);
  expect(Math.abs((at ?? 0) - Date.now() / 1000)).toBeLessThan(5);
  // Whoever it is for took the file away.
  fs.rmSync(dir, { recursive: true });
  await once(spawn("/bin/sh", ["-c", "exit 0"]), "close");
});
