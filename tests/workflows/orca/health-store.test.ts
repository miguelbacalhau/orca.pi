import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  countFailure,
  fileSignal,
  HEALTH_VERSION,
  healthDir,
  improvementsDir,
  insideCheckout,
  markTold,
  mergeEntry,
  noteHealth,
  outsideHealthDir,
  putOff,
  readEntries,
  readSignal,
  readSignals,
  setVerdict,
  takeUp,
  timesSeen,
  waiting,
  writeEntry,
} from "../../../src/workflows/orca/health-store.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-health-"));
  made.push(dir);
  return path.join(dir, "health");
}
const from = { kind: "session" as const, session: "s1" };
const at = (minute: number) => new Date(Date.UTC(2026, 0, 2, 10, minute));
const confirmed = {
  about: "orca" as const,
  cause: "The retry counts a sleep as a failure",
  improvement: "Do not count it",
  evidence: ["journal.jsonl 10:02: outage"],
  orca: "0.1.1 abc1234",
  repository: "/repo",
};

describe("health store", () => {
  it("keeps the places apart: the project's, one outside a layout, and Orca's own", () => {
    expect(healthDir("/r/.orca/pi")).toBe("/r/.orca/pi/health");
    expect(improvementsDir("/home/u")).toBe("/home/u/.orca/improvements");
    const a = outsideHealthDir("/home/u", "/a/.git/orca/logs");
    expect(a).toMatch(/^\/home\/u\/\.orca\/health\/[a-f0-9]{16}$/);
    expect(outsideHealthDir("/home/u", "/b/.git/orca/logs")).not.toBe(a);
  });

  it("knows a place a checkout could stage, through links and before it exists", () => {
    const root = temp();
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    expect(insideCheckout(improvementsDir(home))).toBe(false);
    const checkout = path.join(root, "checkout");
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    expect(insideCheckout(path.join(checkout, "a", "b"))).toBe(true);
    fs.symlinkSync(checkout, path.join(home, ".orca"));
    expect(insideCheckout(improvementsDir(home))).toBe(true);
    // Nor is anything written through a link where the records would be.
    const dir = path.join(root, "health");
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(checkout, path.join(dir, "signals"));
    expect(() => fileSignal(dir, { from, what: "odd" })).toThrow("is a link");
    expect(fs.readdirSync(checkout)).toEqual([".git"]);
  });

  it("files a signal as one file that waits, bounded and without what was not said", () => {
    const dir = temp();
    const signal = fileSignal(
      dir,
      { from, what: `  ${"x".repeat(3000)}  `, where: " ", guess: "a guess" },
      at(0),
    );
    expect(signal).toMatchObject({
      version: HEALTH_VERSION,
      at: at(0).toISOString(),
      count: 1,
      guess: "a guess",
    });
    expect(signal.what).toHaveLength(2000);
    expect("where" in signal).toBe(false);
    expect(fs.readdirSync(path.join(dir, "signals"))).toEqual([
      `${signal.id}.json`,
    ]);
    expect(waiting(readSignals(dir))).toEqual([signal]);
    expect(() => fileSignal(dir, { from, what: "  " })).toThrow(
      /what was seen/,
    );
  });

  it("only counts an Orca-made signal again, answered or not", () => {
    const dir = temp();
    const orca = { kind: "orca" as const };
    const first = fileSignal(
      dir,
      { from: orca, what: "retry", key: "k" },
      at(0),
    );
    const again = fileSignal(
      dir,
      { from: orca, what: "retry 2", key: "k" },
      at(1),
    );
    expect(again).toMatchObject({
      id: first.id,
      what: "retry",
      count: 2,
      last: at(1).toISOString(),
    });
    setVerdict(dir, first.id, { verdict: "not-a-problem", summary: "meant" });
    expect(
      fileSignal(dir, { from: orca, what: "retry 3", key: "k" }).count,
    ).toBe(3);
    // Another key, and a signal without one, are signals of their own.
    fileSignal(dir, { from: orca, what: "other", key: "k2" });
    fileSignal(dir, { from, what: "retry" });
    fileSignal(dir, { from, what: "retry" });
    expect(readSignals(dir)).toHaveLength(4);
    expect(waiting(readSignals(dir))).toHaveLength(3);
  });

  it("records what became of a signal, step by step", () => {
    const dir = temp();
    const { id } = fileSignal(
      dir,
      { from, what: "stuck", objective: "o" },
      at(0),
    );
    takeUp(dir, id, at(1));
    markTold(dir, id, "taken", at(1));
    expect(countFailure(dir, id).failed).toBe(1);
    expect(countFailure(dir, id).failed).toBe(2);
    putOff(dir, id, "the build runs", at(2));
    expect(waiting(readSignals(dir))).toHaveLength(1);
    setVerdict(dir, id, { verdict: "too-early", summary: "still runs" }, at(3));
    markTold(dir, id, "result", at(3));
    expect(readSignal(dir, id)).toMatchObject({
      taken: at(1).toISOString(),
      early: { at: at(2).toISOString(), summary: "the build runs" },
      result: { at: at(3).toISOString(), verdict: "too-early" },
      told: { taken: at(1).toISOString(), result: at(3).toISOString() },
    });
    expect(waiting(readSignals(dir))).toEqual([]);
    expect(() => takeUp(dir, "S-none")).toThrow(/No health signal/);
  });

  it("writes an entry that keeps the cause apart from the noticer's guess", () => {
    const dir = temp();
    const signal = fileSignal(
      dir,
      { from, what: "the build stopped", where: "P1", guess: "the provider" },
      at(0),
    );
    const entry = writeEntry(
      dir,
      signal,
      { ...confirmed, size: "small" },
      "no",
      at(5),
    );
    expect(readEntries(dir)).toEqual([entry]);
    expect(entry).toMatchObject({
      about: "orca",
      cause: confirmed.cause,
      size: "small",
      orca: "0.1.1 abc1234",
      seen: [
        {
          signal: signal.id,
          what: "the build stopped",
          where: "P1",
          guess: "the provider",
          guessHeld: "no",
        },
      ],
    });
  });

  it("merges a signal of the same cause into its entry instead of adding one", () => {
    const dir = temp();
    const first = fileSignal(dir, { from, what: "one" }, at(0));
    const second = fileSignal(
      dir,
      { from: { kind: "orca" }, what: "two", key: "k" },
      at(1),
    );
    fileSignal(dir, { from: { kind: "orca" }, what: "two", key: "k" }, at(2));
    const entry = writeEntry(dir, first, confirmed, undefined, at(3));
    const merged = mergeEntry(dir, entry.id, second, undefined, at(4));
    expect(merged?.seen.map((seen) => seen.signal)).toEqual([
      first.id,
      second.id,
    ]);
    expect(merged?.updated).toBe(at(4).toISOString());
    // Merging the same signal twice adds nothing.
    expect(mergeEntry(dir, entry.id, second)?.seen).toHaveLength(2);
    expect(readEntries(dir)).toHaveLength(1);
    expect(timesSeen(merged as never, readSignals(dir))).toBe(3);
    expect(mergeEntry(dir, "H-none", second)).toBeUndefined();
  });

  it("leaves a record of another version, or a broken one, unread", () => {
    const dir = temp();
    const signal = fileSignal(dir, { from, what: "one" });
    const folder = path.join(dir, "signals");
    fs.writeFileSync(
      path.join(folder, "S-old.json"),
      JSON.stringify({ ...signal, id: "S-old", version: 0 }),
    );
    fs.writeFileSync(path.join(folder, "S-torn.json"), "{");
    expect(readSignals(dir)).toEqual([signal]);
    expect(readSignal(dir, "S-old")).toBeUndefined();
    expect(readSignals(temp())).toEqual([]);
  });

  it("files a note without ever failing whoever noted it", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-health-note-"));
    made.push(root);
    const dir = path.join(root, "health");
    noteHealth(dir, { from: { kind: "orca" }, what: "a retry", key: "k" });
    expect(readSignals(dir)).toHaveLength(1);
    // A place that cannot be written, and a note that says nothing.
    fs.writeFileSync(path.join(root, "file"), "");
    expect(() =>
      noteHealth(path.join(root, "file", "health"), {
        from: { kind: "orca" },
        what: "a retry",
      }),
    ).not.toThrow();
    expect(() =>
      noteHealth(dir, { from: { kind: "orca" }, what: " " }),
    ).not.toThrow();
    expect(readSignals(dir)).toHaveLength(1);
  });
});
