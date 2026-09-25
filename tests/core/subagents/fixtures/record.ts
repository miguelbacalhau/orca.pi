/**
 * Re-records the `*.jsonl` fixtures beside this file from real
 * `pi --mode json` runs against the scripted provider in `faux-provider.ts`.
 * Run it by hand after a pi upgrade: `bun tests/core/subagents/fixtures/record.ts`.
 * Not a test; vitest never loads it.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const here = import.meta.dirname;
const pi = path.join(here, "../../../../node_modules/.bin/pi");

/** Scenario name → milliseconds after which the run is SIGTERM'd, if ever. */
const scenarios: Record<string, number | undefined> = {
  tools: undefined,
  error: undefined,
  aborted: undefined,
  retry: undefined,
  killed: 1500,
};

async function record(name: string, killAfter: number | undefined) {
  const work = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-fixture-")),
  );
  fs.writeFileSync(path.join(work, "notes.txt"), "hello world\n");
  const child = spawn(
    pi,
    [
      "--mode",
      "json",
      "-p",
      "--no-session",
      "--no-extensions",
      "--offline",
      "--approve",
      "-e",
      path.join(here, "faux-provider.ts"),
      "--model",
      "faux/scripted",
      "Please edit notes.txt",
    ],
    {
      cwd: work,
      env: { ...process.env, FAUX_SCENARIO: name },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  if (killAfter !== undefined)
    setTimeout(() => child.kill("SIGTERM"), killAfter);
  await new Promise((resolve) => child.on("close", resolve));
  fs.rmSync(work, { recursive: true, force: true });
  // Stable across machines: the temp dir becomes /work.
  const stable = out.split(work).join("/work");
  fs.writeFileSync(path.join(here, `${name}.jsonl`), stable);
  console.log(`${name}: ${stable.split("\n").length - 1} events`);
}

for (const [name, killAfter] of Object.entries(scenarios)) {
  await record(name, killAfter);
}
