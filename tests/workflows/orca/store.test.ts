import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  event,
  events,
  journalLinesParsed,
} from "../../../src/workflows/orca/store.ts";
import { fixture } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
describe("shared feature storage", () => {
  it("fails closed on corruption instead of omitting ready work", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    fs.writeFileSync(
      path.join(f.bare.main, "events.jsonl"),
      'not json\n{"partial":',
    );
    expect(() => events(f.bare.main)).toThrow("corrupt journal");
  });
  it("writes no entry of a type it does not know", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    expect(() => event(f.bare.main, "nope", {})).toThrow(
      "Unknown Orca event type: nope",
    );
    expect(events(f.bare.main)).toEqual([]);
  });
  it("refuses a journal line of another version by name, on a first read and on a later one", async () => {
    const old =
      '{"version":1,"at":"2026-09-01T00:00:00.000Z","type":"final-concluded","data":{"outcome":"P9"}}\n';
    const refusal =
      /events\.jsonl is a version 1 record; this Orca reads version 5 only and does not migrate/;
    const first = await fixture();
    cleanups.push(first.bare.cleanup);
    fs.writeFileSync(path.join(first.bare.main, "events.jsonl"), old);
    expect(() => events(first.bare.main)).toThrow(refusal);
    // Appended to a journal already read: the incremental read refuses it too.
    const later = await fixture();
    cleanups.push(later.bare.cleanup);
    event(later.bare.main, "final-concluded", { outcome: "P0" });
    expect(events(later.bare.main)).toHaveLength(1);
    fs.appendFileSync(path.join(later.bare.main, "events.jsonl"), old);
    expect(() => events(later.bare.main)).toThrow(refusal);
  });
});

describe("cheap reads", () => {
  it("parses an unchanged journal once and an append's line alone", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    for (let i = 0; i < 5; i++)
      event(f.bare.main, "final-concluded", { outcome: `P${i}` });
    events(f.bare.main);
    const parsed = journalLinesParsed();
    const first = events(f.bare.main);
    expect(journalLinesParsed()).toBe(parsed);
    expect(Object.isFrozen(first)).toBe(true);
    event(f.bare.main, "final-concluded", { outcome: "P5" });
    const grown = events(f.bare.main);
    expect(journalLinesParsed()).toBe(parsed + 1);
    expect(grown.map((e) => (e.data as { outcome: string }).outcome)).toEqual([
      "P0",
      "P1",
      "P2",
      "P3",
      "P4",
      "P5",
    ]);
  });

  it("parses a replaced journal in full and leaves out a torn tail", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const file = path.join(f.bare.main, "events.jsonl");
    for (let i = 0; i < 3; i++)
      event(f.bare.main, "final-concluded", { outcome: `P${i}` });
    events(f.bare.main);
    // A rollback's new inode, even one the same length as before.
    const text = fs.readFileSync(file, "utf8");
    fs.writeFileSync(`${file}.tmp`, text.replace("P1", "Q1"));
    fs.renameSync(`${file}.tmp`, file);
    const parsed = journalLinesParsed();
    expect(
      events(f.bare.main).map((e) => (e.data as { outcome: string }).outcome),
    ).toEqual(["P0", "Q1", "P2"]);
    expect(journalLinesParsed()).toBe(parsed + 3);
    fs.appendFileSync(file, '{"version":5,');
    expect(events(f.bare.main)).toHaveLength(3);
    // Completing the tail on the same inode is read as the new line it is.
    fs.appendFileSync(
      file,
      `"at":"2026-09-01T00:00:00.000Z","type":"final-concluded","data":{"outcome":"P3"}}\n`,
    );
    expect(
      events(f.bare.main).map((e) => (e.data as { outcome: string }).outcome),
    ).toEqual(["P0", "Q1", "P2", "P3"]);
  });
});
