import * as fs from "node:fs";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import {
  changeSchema,
  reviewSchema,
} from "../../../src/workflows/orca/contracts.ts";
import {
  takeHealthNotes,
  withHealthNotes,
} from "../../../src/workflows/orca/health-notes.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("health notes of a build's agents", () => {
  it("adds an optional list to a reply's schema and leaves the schema itself as it was", () => {
    for (const schema of [changeSchema, reviewSchema]) {
      const before = JSON.stringify(schema);
      const extended = withHealthNotes(schema);
      expect(JSON.stringify(schema)).toBe(before);
      expect(Object.keys(extended.properties)).toEqual([
        ...Object.keys(schema.properties),
        "health",
      ]);
      expect(extended.required).toEqual(schema.required);
      // Twice is once.
      expect(withHealthNotes(extended)).toBe(extended);
    }
    const reply = { findings: [] };
    const noted = { ...reply, health: [{ what: "the same failure again" }] };
    expect(Check(reviewSchema, noted)).toBe(false);
    expect(Check(withHealthNotes(reviewSchema), noted)).toBe(true);
    // A reply without the list is as good as before.
    expect(Check(withHealthNotes(reviewSchema), reply)).toBe(true);
    // A note that came out wrong costs no turn: it is only not filed.
    const wrong = {
      ...reply,
      health: [{}, "odd", { what: "", where: "x" }, { what: "x", guess: null }],
    };
    expect(Check(withHealthNotes(reviewSchema), wrong)).toBe(true);
    expect(takeHealthNotes(wrong)).toEqual({ answer: reply, notes: [] });
    for (const health of [null, "odd", { what: "not in a list" }]) {
      expect(Check(withHealthNotes(reviewSchema), { ...reply, health })).toBe(
        true,
      );
      expect(takeHealthNotes({ ...reply, health })).toEqual({
        answer: reply,
        notes: [],
      });
    }
    const text = Type.String();
    expect(withHealthNotes(text)).toBe(text);
  });

  it("takes the notes off an answer, which then meets the schema it was asked under", () => {
    const answer = {
      findings: [],
      health: [
        { what: "one", where: "P1", guess: "a guess" },
        { what: "" },
        "not a note",
        { what: "two" },
        { what: "three" },
        { what: "four" },
      ],
    };
    const taken = takeHealthNotes(answer);
    expect(taken.answer).toEqual({ findings: [] });
    expect(Check(reviewSchema, taken.answer)).toBe(true);
    // At most three, and only what is a note.
    expect(taken.notes).toEqual([
      { what: "one", where: "P1", guess: "a guess" },
      { what: "two" },
      { what: "three" },
    ]);
    expect(takeHealthNotes({ findings: [], health: "x" })).toEqual({
      answer: { findings: [] },
      notes: [],
    });
    for (const other of [null, "text", [1], { findings: [] }])
      expect(takeHealthNotes(other)).toEqual({ answer: other, notes: [] });
  });
});
