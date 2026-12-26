import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildEvidence,
  powerLines,
  removeEvidence,
  sweepEvidence,
} from "../../../src/workflows/orca/health-evidence.ts";
import {
  evidenceRoot,
  fileSignal,
  takeUp,
} from "../../../src/workflows/orca/health-store.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-health-ev-"));
  made.push(dir);
  return dir;
}
const write = (file: string, content: string | Buffer) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

const POWER = [
  "2026-01-01 08:00:00 +0000 Sleep               \tEntering Sleep state due to 'Clamshell Sleep'",
  "2026-01-02 09:30:17 +0100 Sleep               \tEntering Sleep state due to 'Clamshell Sleep':TCPKeepAlive=active",
  "2026-01-02 09:31:00 +0100 Assertions          \tPID 1 Created PreventUserIdleSystemSleep",
  "2026-01-02 09:45:00 +0100 DarkWake            \tDarkWake from Deep Idle",
  "2026-01-02 10:45:02 +0100 Wake                \tDarkWake to FullWake from Deep Idle",
  "Sleep/Wakes since boot: 12",
].join("\n");

describe("health evidence", () => {
  it("keeps the power log's sleeps and wakes since a time, whatever their zone", () => {
    expect(powerLines(POWER, new Date("2026-01-02T08:40:00Z"))).toEqual([
      expect.stringContaining("09:45:00 +0100 DarkWake"),
      expect.stringContaining("10:45:02 +0100 Wake"),
    ]);
    expect(powerLines(POWER, new Date("2026-01-02T00:00:00Z"))).toHaveLength(3);
  });

  it("copies what a validator reads into one folder, and names each part", async () => {
    const root = temp();
    const dir = path.join(root, "health");
    const records = path.join(root, "objectives", "20260102-100000-two-files");
    write(path.join(records, "journal.jsonl"), '{"type":"created"}\n');
    write(path.join(records, "loop", "P1", "1", "events.jsonl"), "{}\n");
    fs.symlinkSync(root, path.join(records, "link"));
    const logs = path.join(root, "logs");
    write(path.join(logs, "20260102-agent-a.jsonl"), "{}\n");
    write(path.join(logs, "session-1.jsonl"), "{}\n");
    const conversation = path.join(root, "sessions", "chat.jsonl");
    write(conversation, '{"type":"message"}\n');
    const chat = path.join(
      logs,
      "20260102-100000-two-files-20260102-100500.jsonl",
    );
    write(chat, '{"type":"session"}\n');
    const checks = path.join(root, "checks.json");
    write(checks, '{"checks":[]}\n');
    const script = path.join(root, "setup");
    write(script, "npm ci\n");
    const orca = path.join(root, "orca-package");
    write(path.join(orca, "src", "index.ts"), "export {};\n");
    write(path.join(orca, "README.md"), "# Orca\n");
    write(path.join(orca, "node_modules", "x", "index.js"), "");
    const signal = takeUp(
      dir,
      fileSignal(
        dir,
        {
          from: { kind: "session", session: "session-1", conversation },
          objective: "20260102-100000-two-files",
          what: "the build stopped",
        },
        new Date("2026-01-02T09:00:00Z"),
      ).id,
    );
    const asked: string[][] = [];
    const evidence = await buildEvidence({
      dir,
      signal,
      records,
      conversation: chat,
      recordings: [
        path.join(logs, "20260102-agent-a.jsonl"),
        path.join(logs, "session-1.jsonl"),
        path.join(logs, "never-written.jsonl"),
      ],
      checks,
      setup: script,
      orca,
      platform: "darwin",
      // Validated days later, the power log still begins before the signal.
      now: new Date("2026-01-05T12:00:00Z"),
      exec: {
        exec: async (command, args) => {
          asked.push([command, ...args]);
          return {
            stdout: POWER,
            stderr: "",
            code: 0,
            killed: false,
            truncated: false,
          };
        },
      },
    });
    const { folder } = evidence;
    expect(path.dirname(folder)).toBe(evidenceRoot(dir));
    const at = (...parts: string[]) => path.join(folder, ...parts);
    // The signal as filed, without what the validator's own run added.
    expect(JSON.parse(fs.readFileSync(at("signal.json"), "utf8"))).toEqual({
      ...signal,
      taken: undefined,
    });
    const objective = at("objective", "20260102-100000-two-files");
    expect(fs.readFileSync(path.join(objective, "journal.jsonl"), "utf8")).toBe(
      '{"type":"created"}\n',
    );
    expect(
      fs.existsSync(path.join(objective, "loop", "P1", "1", "events.jsonl")),
    ).toBe(true);
    // A link is never followed out of the records.
    expect(fs.existsSync(path.join(objective, "link"))).toBe(false);
    expect(fs.readdirSync(at("recordings")).sort()).toEqual([
      "20260102-agent-a.jsonl",
      "session-1.jsonl",
    ]);
    // The objective's chat is no record of it: it is copied from the log root.
    expect(fs.readFileSync(at("objective-conversation.jsonl"), "utf8")).toBe(
      '{"type":"session"}\n',
    );
    expect(fs.readFileSync(at("noticer-conversation.jsonl"), "utf8")).toBe(
      '{"type":"message"}\n',
    );
    expect(evidence.layout.join("\n")).not.toContain("conversation.jsonl (");
    expect(fs.existsSync(at("checks.json"))).toBe(true);
    expect(fs.readFileSync(at("setup"), "utf8")).toBe("npm ci\n");
    expect(fs.existsSync(at("orca", "src", "index.ts"))).toBe(true);
    expect(fs.existsSync(at("orca", "node_modules"))).toBe(false);
    expect(asked).toEqual([["pmset", "-g", "log"]]);
    expect(fs.readFileSync(at("power.log"), "utf8").split("\n")).toHaveLength(
      4,
    );
    expect(evidence.layout.map((line) => line.split(":")[0])).toEqual([
      "signal.json",
      "objective/20260102-100000-two-files/",
      "recordings/*.jsonl",
      "objective-conversation.jsonl",
      "noticer-conversation.jsonl",
      "setup",
      "checks.json",
      "orca/",
      "power.log",
    ]);
    removeEvidence(folder);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it("builds from a signal alone, off a Mac, and sweeps what was left behind", async () => {
    const root = temp();
    const dir = path.join(root, "health");
    const signal = fileSignal(dir, { from: { kind: "orca" }, what: "odd" });
    const evidence = await buildEvidence({
      dir,
      signal,
      recordings: [],
      checks: path.join(root, "no-checks.json"),
      orca: path.join(root, "no-package"),
      platform: "linux",
      exec: {
        exec: async () => {
          throw new Error("never asked");
        },
      },
    });
    expect(fs.readdirSync(evidence.folder).sort()).toEqual(["signal.json"]);
    // The copies are the owner's alone.
    expect(fs.statSync(evidence.folder).mode & 0o077).toBe(0);
    expect(evidence.layout).toHaveLength(2);
    // The objective's own session signalled: its chat is copied once.
    const chat = path.join(root, "chat.jsonl");
    write(chat, "{}\n");
    const own = await buildEvidence({
      dir,
      signal: fileSignal(dir, {
        from: { kind: "session", conversation: chat },
        what: "odd too",
      }),
      conversation: chat,
      recordings: [],
      orca: path.join(root, "no-package"),
      platform: "linux",
    });
    expect(fs.readdirSync(own.folder).sort()).toEqual([
      "noticer-conversation.jsonl",
      "signal.json",
    ]);
    sweepEvidence(dir);
    expect(fs.existsSync(evidenceRoot(dir))).toBe(false);
    expect(fs.existsSync(path.join(dir, "signals"))).toBe(true);
  });

  it("leaves no folder behind when it is stopped or fails half way", async () => {
    const root = temp();
    const dir = path.join(root, "health");
    const signal = fileSignal(dir, { from: { kind: "orca" }, what: "odd" });
    const sources = {
      dir,
      signal,
      recordings: [],
      orca: path.join(root, "no-package"),
      platform: "linux" as const,
    };
    const abort = new AbortController();
    abort.abort();
    await expect(
      buildEvidence({ ...sources, abort: abort.signal }),
    ).rejects.toThrow("Validation stopped");
    // A setup script that cannot be copied, a directory, costs no validation.
    fs.mkdirSync(path.join(root, "setup-dir"));
    const odd = await buildEvidence({
      ...sources,
      setup: path.join(root, "setup-dir"),
    });
    expect(odd.layout).toContain(
      "setup: .orca/setup is there and could not be copied",
    );
    expect(fs.existsSync(path.join(odd.folder, "setup"))).toBe(false);
    removeEvidence(odd.folder);
    // A checks file that cannot be copied: a directory.
    fs.mkdirSync(path.join(root, "checks.json"));
    await expect(
      buildEvidence({ ...sources, checks: path.join(root, "checks.json") }),
    ).rejects.toThrow();
    expect(fs.readdirSync(evidenceRoot(dir))).toEqual([]);
  });

  it("copies a file that is too large as its head and tail, in whole lines", async () => {
    const root = temp();
    const dir = path.join(root, "health");
    const records = path.join(root, "records");
    const row = `${"x".repeat(1023)}\n`;
    const rows = 9 * 1024;
    write(path.join(records, "events.jsonl"), row.repeat(rows));
    write(path.join(records, "small.json"), "{}\n");
    const signal = fileSignal(dir, {
      from: { kind: "orca" },
      objective: "o",
      what: "odd",
    });
    const evidence = await buildEvidence({
      dir,
      signal,
      records,
      recordings: [],
      orca: path.join(root, "no-package"),
      platform: "linux",
    });
    const copy = fs.readFileSync(
      path.join(evidence.folder, "objective", "o", "events.jsonl"),
      "utf8",
    );
    expect(copy.length).toBeLessThan(8 * 1024 * 1024 + 200);
    const lines = copy.split("\n");
    const marker = lines.find((line) => line.startsWith("[Orca left out"));
    expect(marker).toMatch(
      /^\[Orca left out \d+ bytes here: the file has 9437184\]$/,
    );
    expect(
      lines.every(
        (line) => line === "" || line === marker || line.length === 1023,
      ),
    ).toBe(true);
    expect(evidence.layout[1]).toContain("cut to head and tail: events.jsonl");
  });
});
