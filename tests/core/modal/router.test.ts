import { describe, expect, it } from "vitest";
import { routeNormal } from "../../../src/core/modal/router.ts";
import type { ModeDefinition } from "../../../src/core/modal/types.ts";

const insert: ModeDefinition = { name: "insert", handleInput: () => {} };

/** Stands in for the registry: only "i" is a registered entry key. */
const modeForKey = (key: string): ModeDefinition | undefined =>
  key === "i" ? insert : undefined;

describe("routeNormal", () => {
  it("enters the mode a single printable entry key maps to", () => {
    expect(routeNormal("i", modeForKey)).toEqual({
      kind: "enter",
      mode: "insert",
    });
  });

  it("swallows printables, printable runs, pastes, and mixed chunks", () => {
    for (const data of [
      // Unmapped single printables.
      "x",
      " ",
      "~",
      "1",
      // Multi-char printable runs, an entry key's included.
      "abc",
      "\u{1f600}",
      // Bracketed paste, wherever the marker sits.
      "\x1b[200~hello\x1b[201~",
      "abc\x1b[200~x",
      "\x1b[200~i\x1b[201~",
      // The stock editor inserts a whole chunk once its first char is
      // printable, so a chunk mixing printables with controls never reaches it.
      "a\x01",
      "i\r",
      "hi\x7f",
      "\x01a",
      "\r\rtext",
    ]) {
      expect(routeNormal(data, modeForKey)).toEqual({ kind: "swallow" });
    }
  });

  it("passes control chars and non-paste escape sequences through", () => {
    for (const data of [
      "\r",
      "\x01",
      "\x04",
      "\x7f",
      "\x1b",
      "\x1b[A",
      "\x1b[3~",
      "\x01\x04",
    ]) {
      expect(routeNormal(data, modeForKey)).toEqual({ kind: "passthrough" });
    }
  });
});
