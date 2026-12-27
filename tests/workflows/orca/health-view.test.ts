import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LiveIssue } from "../../../src/workflows/orca/health-live.ts";
import {
  decide,
  fileSignal,
  mergeEntry,
  readRecords,
  reopen,
  setVerdict,
  takeUp,
  writeEntry,
} from "../../../src/workflows/orca/health-store.ts";
import {
  ANSWERED_SHOWN,
  listHealth,
  settled,
  WHOSE,
} from "../../../src/workflows/orca/health-view.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});
function places() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-health-view-"));
  made.push(root);
  return {
    dir: path.join(root, "health"),
    improvements: path.join(root, "improvements"),
  };
}
const from = { kind: "session" as const, session: "s1" };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 25, 10, minute));
const confirmed = {
  about: "project" as const,
  title: "The lint check reads a stale cache",
  cause: "The lint check\nreads a stale cache",
  improvement: "Clear it first",
  evidence: ["checks.json: lint"],
  orca: "0.1.1 abc1234",
  repository: "/repo",
};
const issue = (overrides: Partial<LiveIssue> = {}): LiveIssue => ({
  id: "setup",
  level: "warning",
  title: "No setup script yet",
  cause: "No .orca/setup",
  state: "absent",
  fix: "setup",
  evidence: [],
  ...overrides,
});
const list = (
  p: ReturnType<typeof places>,
  live: LiveIssue[] = [],
  apart = true,
) =>
  listHealth({
    live,
    project: { dir: p.dir, records: readRecords(p.dir) },
    ...(apart
      ? { orca: { dir: p.improvements, records: readRecords(p.improvements) } }
      : {}),
  });
const rows = (listing: ReturnType<typeof list>) =>
  listing.items.map((item) => `${item.state} ${item.title}`);

describe("the health list", () => {
  it("is empty where nothing is wrong", () => {
    expect(list(places())).toEqual({
      items: [],
      open: 0,
      blocking: 0,
      unread: [],
    });
  });

  it("gives a title nothing a terminal would obey", () => {
    const p = places();
    const signal = fileSignal(p.dir, {
      from: { kind: "orca" },
      what: "odd\x1b]0;owned\x07 output",
    });
    writeEntry(p.dir, signal, {
      ...confirmed,
      title: "The \x1b[2Jcache\nis stale",
    });
    const titles = list(p).items.map((item) => item.title);
    expect(titles).toContain("The cache is stale");
    expect(titles.join()).not.toContain("\x1b");
  });

  it("orders what blocks, what warns, open entries, signals under way, and then what is settled", () => {
    const p = places();
    const older = writeEntry(
      p.dir,
      fileSignal(p.dir, { from, what: "lint failed twice" }, at(1)),
      confirmed,
      undefined,
      at(2),
    );
    const orca = writeEntry(
      p.improvements,
      fileSignal(p.dir, { from, what: "a retry counted a sleep" }, at(3)),
      { ...confirmed, about: "orca", title: "A sleep counts as a failure" },
      undefined,
      at(4),
    );
    const done = writeEntry(
      p.dir,
      fileSignal(p.dir, { from, what: "the registry was down" }, at(5)),
      { ...confirmed, about: "environment", title: "The registry was down" },
      undefined,
      at(6),
    );
    decide(p.dir, done.id, { state: "done" }, at(7));
    const dropped = writeEntry(
      p.dir,
      fileSignal(p.dir, { from, what: "slow disk" }, at(8)),
      { ...confirmed, about: "user", title: "The disk is slow" },
      undefined,
      at(9),
    );
    decide(p.dir, dropped.id, { state: "dismissed" }, at(10));
    for (const entry of [older, orca, done, dropped])
      for (const seen of entry.seen)
        setVerdict(
          p.dir,
          seen.signal,
          { verdict: "confirmed", summary: entry.cause, entry: entry.id },
          at(11),
        );
    const fine = fileSignal(p.dir, { from, what: "a slow test" }, at(12));
    setVerdict(p.dir, fine.id, { verdict: "not-a-problem", summary: "ok" });
    const taken = fileSignal(p.dir, { from, what: "it hangs" }, at(13));
    takeUp(p.dir, taken.id, at(14));
    fileSignal(p.dir, { from, what: "it waits" }, at(15));
    const listing = list(p, [
      issue({ id: "checks", level: "blocking", title: "No checks yet" }),
      issue(),
    ]);
    expect(rows(listing)).toEqual([
      "blocking No checks yet",
      "warning No setup script yet",
      "open A sleep counts as a failure",
      "open The lint check reads a stale cache",
      "validating it waits",
      "validating it hangs",
      "done The registry was down",
      "dismissed The disk is slow",
      "not-a-problem a slow test",
    ]);
    expect(listing.items.map(settled)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      true,
      true,
      true,
    ]);
    // Open is what is wrong and undecided: no signal, nothing settled.
    expect(listing).toMatchObject({ open: 4, blocking: 1 });
    // Whose each is to fix, in the one set of words: what Orca reads from the
    // repository is the project's, and a signal nobody confirmed is nobody's.
    expect(listing.items.map((item) => item.whose)).toEqual([
      "your project",
      "your project",
      "Orca itself",
      "your project",
      undefined,
      undefined,
      "this machine",
      "how Orca is used",
      undefined,
    ]);
    expect(Object.values(WHOSE)).toEqual([
      "Orca itself",
      "your project",
      "this machine",
      "how Orca is used",
    ]);
    expect(
      list(p, [issue({ id: "lock:20260102-two-files:executor" })]).items[0]
        ?.whose,
    ).toBe("your project");
    // Each knows the directory its mark belongs in.
    expect(listing.items[2]).toMatchObject({ dir: p.improvements, seen: 1 });
    expect(listing.items[3].dir).toBe(p.dir);
    expect(list(p).open).toBe(2);
  });

  it("shows an entry again when its cause is seen after it was marked done, and keeps a dismissed one", () => {
    const p = places();
    const signal = fileSignal(
      p.dir,
      { from: { kind: "orca" }, what: "a step was retried", key: "k" },
      at(1),
    );
    const entry = writeEntry(p.dir, signal, confirmed, undefined, at(2));
    setVerdict(
      p.dir,
      signal.id,
      { verdict: "confirmed", summary: entry.cause, entry: entry.id },
      at(2),
    );
    decide(p.dir, entry.id, { state: "done" }, at(3));
    expect(rows(list(p))).toEqual(["done The lint check reads a stale cache"]);
    // The same Orca-made signal, counted again.
    fileSignal(
      p.dir,
      { from: { kind: "orca" }, what: "a step was retried", key: "k" },
      at(4),
    );
    const again = list(p);
    expect(again.items[0]).toMatchObject({
      state: "seen-again",
      open: true,
      seen: 2,
      decided: { state: "done" },
      // Since when it is open again, which the entry's own time does not say.
      last: at(4).toISOString(),
    });
    expect(again.items[0].entry?.updated).toBe(at(2).toISOString());
    // Marked done once more, it is done until the next time.
    decide(p.dir, entry.id, { state: "done" }, at(5));
    expect(list(p).items[0].state).toBe("done");
    // Another signal that a validator found to have the same cause.
    const other = fileSignal(p.dir, { from, what: "again" }, at(6));
    mergeEntry(p.dir, entry.id, other, undefined, at(7));
    setVerdict(
      p.dir,
      other.id,
      { verdict: "confirmed", summary: "", entry: entry.id, merged: true },
      at(7),
    );
    expect(list(p).items[0].state).toBe("seen-again");
    decide(p.dir, entry.id, { state: "dismissed" }, at(8));
    fileSignal(
      p.dir,
      { from: { kind: "orca" }, what: "a step was retried", key: "k" },
      at(9),
    );
    expect(list(p).items[0]).toMatchObject({ state: "dismissed", seen: 4 });
    reopen(p.dir, entry.id);
    expect(list(p).items[0].state).toBe("open");
  });

  it("holds a dismissal of a live issue for the state it was made for alone", () => {
    const p = places();
    decide(p.dir, "setup", { state: "dismissed", bound: "absent" });
    const same = list(p, [issue()]);
    expect(same.items[0]).toMatchObject({ state: "dismissed", open: false });
    expect(same.open).toBe(0);
    const moved = list(p, [issue({ state: "drifted:f2" })]);
    expect(moved.items[0]).toMatchObject({ state: "warning", open: true });
    expect(moved.items[0].decided).toBeUndefined();
  });

  it("lists the newest of what a validator did not confirm, and counts what does not read", () => {
    const p = places();
    for (let i = 0; i < ANSWERED_SHOWN + 2; i++) {
      const signal = fileSignal(p.dir, { from, what: `note ${i}` }, at(i));
      setVerdict(p.dir, signal.id, { verdict: "cannot-tell", summary: "?" });
    }
    fs.mkdirSync(path.join(p.dir, "entries"));
    fs.writeFileSync(
      path.join(p.dir, "entries", "H-old.json"),
      JSON.stringify({ version: 1 }),
    );
    const listing = list(p, [], false);
    expect(listing.items).toHaveLength(ANSWERED_SHOWN);
    expect(listing.items[0].title).toBe(`note ${ANSWERED_SHOWN + 1}`);
    expect(listing.unread).toEqual([{ dir: p.dir, version: 1, broken: 0 }]);
  });
});
