import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claimTold,
  countFailure,
  decide,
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
  readMarks,
  readRecords,
  readSignal,
  readSignals,
  reopen,
  settleMarks,
  setVerdict,
  takeUp,
  timesSeen,
  unclaimTold,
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
  title: "A sleep counts as a failed retry",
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
      JSON.stringify({ ...signal, id: "S-old", version: 1 }),
    );
    fs.writeFileSync(path.join(folder, "S-torn.json"), "{");
    expect(readSignals(dir)).toEqual([signal]);
    expect(readSignal(dir, "S-old")).toBeUndefined();
    expect(readSignals(temp())).toEqual([]);
    // What is not read is counted, for whoever shows the list.
    expect(readRecords(dir)).toMatchObject({
      signals: [signal],
      unread: { version: 1, broken: 1 },
    });
    expect(readRecords(temp())).toEqual({
      signals: [],
      entries: [],
      marks: new Map(),
      unread: { version: 0, broken: 0 },
    });
  });

  it("keeps on an entry that the doctor's deep pass is its fix", () => {
    const dir = temp();
    const signal = fileSignal(dir, { from, what: "setup failed" });
    const entry = writeEntry(dir, signal, { ...confirmed, fix: "setup" });
    expect(readEntries(dir)).toEqual([entry]);
    expect(entry.fix).toBe("setup");
  });

  it("marks what the user decided, and takes it back", () => {
    const dir = temp();
    decide(dir, "H-1", { state: "done", note: "objective fix-it" }, at(1));
    decide(dir, "lock:a/b:executor", { state: "dismissed", bound: "legacy" });
    expect(readMarks(dir).get("H-1")?.decided).toEqual({
      state: "done",
      at: at(1).toISOString(),
      note: "objective fix-it",
    });
    // An id that no file could be named by is still one mark.
    expect(readMarks(dir).get("lock:a/b:executor")?.decided?.bound).toBe(
      "legacy",
    );
    expect(fs.readdirSync(path.join(dir, "marks"))).toHaveLength(2);
    // The later decision replaces the earlier.
    decide(dir, "H-1", { state: "dismissed" }, at(2));
    expect(readMarks(dir).get("H-1")?.decided).toEqual({
      state: "dismissed",
      at: at(2).toISOString(),
    });
    expect(reopen(dir, "H-1")).toBe(true);
    expect(reopen(dir, "H-1")).toBe(false);
    expect(readMarks(dir).has("H-1")).toBe(false);
    expect(fs.readdirSync(path.join(dir, "marks"))).toHaveLength(1);
  });

  it("lets one chat tell a live issue, once per state", () => {
    const dir = temp();
    expect(claimTold(dir, "setup", "absent")).toBeTypeOf("string");
    expect(claimTold(dir, "setup", "absent")).toBeUndefined();
    // Another state is news; a dismissal is kept beside what was told.
    decide(dir, "setup", { state: "dismissed", bound: "absent" });
    const claim = claimTold(dir, "setup", "drifted:abc");
    expect(claim).toBeTruthy();
    expect(readMarks(dir).get("setup")).toMatchObject({
      decided: { state: "dismissed", bound: "absent" },
      told: { state: "drifted:abc" },
    });
    // Taking the dismissal back keeps what was told.
    expect(reopen(dir, "setup")).toBe(true);
    expect(claimTold(dir, "setup", "drifted:abc")).toBeUndefined();
    // A look older than what another Pi told since claims nothing.
    expect(
      claimTold(dir, "setup", "absent", { seen: new Date(0) }),
    ).toBeUndefined();
    expect(readMarks(dir).get("setup")?.told?.state).toBe("drifted:abc");
    const later = claimTold(dir, "setup", "absent", {
      seen: new Date(Date.now() + 1000),
    });
    expect(later).toBeTruthy();
    // A claim that came to nothing is given back, and only that very one.
    unclaimTold(dir, "setup", claim ?? "");
    expect(readMarks(dir).get("setup")?.told?.state).toBe("absent");
    unclaimTold(dir, "setup", later ?? "");
    expect(readMarks(dir).has("setup")).toBe(false);
  });

  it("forgets the mark of a live issue that is gone, and no entry's", () => {
    const dir = temp();
    const live = (id: string) => !id.startsWith("H-");
    // Nothing to forget makes no folder.
    settleMarks(dir, new Set(), live, at(9));
    expect(fs.existsSync(dir)).toBe(false);
    claimTold(dir, "setup", "absent", { now: at(1) });
    claimTold(dir, "checks", "absent", { now: at(1) });
    decide(dir, "H-1", { state: "done" }, at(1));
    settleMarks(dir, new Set(["checks"]), live, at(2));
    expect([...readMarks(dir).keys()].sort()).toEqual(["H-1", "checks"]);
    // It is back: told again.
    expect(claimTold(dir, "setup", "absent", { now: at(5) })).toBeTruthy();
    // Whoever looked before that, or at that very time, and saw it gone, takes nothing away.
    settleMarks(dir, new Set(["checks"]), live, at(4));
    settleMarks(dir, new Set(["checks"]), live, at(5));
    expect(readMarks(dir).has("setup")).toBe(true);
  });

  it("is not kept from a live issue's mark by the one an older Orca left", () => {
    const dir = temp();
    // As version 2 wrote it: the same id, under the name it had then.
    const old = path.join(dir, "marks", "checks.json");
    fs.mkdirSync(path.dirname(old), { recursive: true });
    const left = JSON.stringify({
      version: 2,
      id: "checks",
      told: { state: "absent", at: at(1).toISOString(), claim: "x" },
    });
    fs.writeFileSync(old, left);
    // The warning is told, and can be dismissed and reopened.
    expect(claimTold(dir, "checks", "absent")).toBeTypeOf("string");
    decide(dir, "checks", { state: "dismissed", bound: "absent" });
    expect(readMarks(dir).get("checks")?.decided?.state).toBe("dismissed");
    expect(reopen(dir, "checks")).toBe(true);
    // The old one is neither read nor touched, only counted.
    expect(fs.readFileSync(old, "utf8")).toBe(left);
    expect(readRecords(dir).unread).toEqual({ version: 1, broken: 0 });
  });

  it("replaces no mark that does not read", () => {
    const dir = temp();
    decide(dir, "H-1", { state: "done" });
    const file = path.join(dir, "marks", "H-1.v3.json");
    const other = JSON.stringify({ version: 99, id: "H-1" });
    fs.writeFileSync(file, other);
    expect(() => decide(dir, "H-1", { state: "dismissed" })).toThrow(
      /does not read/,
    );
    expect(() => claimTold(dir, "H-1", "absent")).toThrow(/does not read/);
    expect(() => reopen(dir, "H-1")).toThrow(/does not read/);
    expect(fs.readFileSync(file, "utf8")).toBe(other);
    // Nor does one that reads under another name stand for it.
    fs.writeFileSync(
      path.join(dir, "marks", "copy.json"),
      JSON.stringify({ version: 3, id: "H-1" }),
    );
    expect(() => decide(dir, "H-1", { state: "dismissed" })).toThrow(
      /does not read/,
    );
    expect(readMarks(dir).size).toBe(0);
    expect(readRecords(dir).unread).toEqual({ version: 1, broken: 1 });
  });

  it("never moves the time a cause was last seen backwards", () => {
    const dir = temp();
    const noticed = {
      from: { kind: "orca" as const },
      what: "a retry",
      key: "k",
    };
    const first = fileSignal(dir, noticed, at(5));
    // One that waited for the lock, with an older time.
    expect(fileSignal(dir, noticed, at(3))).toMatchObject({
      count: 2,
      last: at(5).toISOString(),
    });
    const entry = writeEntry(
      dir,
      first,
      { ...confirmed, about: "project" },
      undefined,
      at(6),
    );
    const other = fileSignal(dir, { from, what: "again" }, at(4));
    const merged = mergeEntry(dir, entry.id, other, undefined, at(4));
    expect(merged).toMatchObject({ updated: at(6).toISOString() });
    // What fixes an entry never changes: a signal whose validation names
    // another fix is not merged into it.
    expect(
      mergeEntry(dir, entry.id, other, undefined, at(7), "setup"),
    ).toBeUndefined();
    expect(readEntries(dir)).toEqual([merged]);
    // A copy of an entry under another name stands for nothing, and is
    // never written over the entry itself.
    fs.writeFileSync(
      path.join(dir, "entries", "0-backup.json"),
      JSON.stringify({ ...entry, cause: "an old copy" }),
    );
    fs.copyFileSync(
      path.join(dir, "signals", `${first.id}.json`),
      path.join(dir, "signals", "0-backup.json"),
    );
    expect(readEntries(dir)).toEqual([merged]);
    expect(readSignals(dir).map(({ id }) => id)).toEqual(
      [first.id, other.id].sort(),
    );
    expect(readRecords(dir).unread).toEqual({ version: 0, broken: 2 });
    expect(mergeEntry(dir, entry.id, other, undefined, at(7))?.cause).toBe(
      entry.cause,
    );
    fs.rmSync(path.join(dir, "entries", "0-backup.json"));
    fs.rmSync(path.join(dir, "signals", "0-backup.json"));
    // An entry about Orca is in every repository's list: no setup fixes it.
    const orca = writeEntry(dir, first, confirmed, undefined, at(6));
    expect(
      mergeEntry(dir, orca.id, other, undefined, at(8), "setup"),
    ).not.toHaveProperty("fix");
    // A decision made since the caller looked stands.
    expect(decide(dir, orca.id, { state: "done" }, at(9), null)).toBe(true);
    expect(decide(dir, orca.id, { state: "dismissed" }, at(10), null)).toBe(
      false,
    );
    expect(readMarks(dir).get(orca.id)?.decided?.state).toBe("done");
    expect(
      decide(dir, orca.id, { state: "dismissed" }, at(10), at(9).toISOString()),
    ).toBe(true);
  });

  it("writes no mark through a link", () => {
    const dir = temp();
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(os.tmpdir(), path.join(dir, "marks"));
    expect(() => decide(dir, "H-1", { state: "done" })).toThrow(/link/);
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
