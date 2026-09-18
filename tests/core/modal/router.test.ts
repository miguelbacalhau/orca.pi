import { describe, expect, it, vi } from "vitest";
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

  it("swallows unmapped single printables", () => {
    for (const data of ["x", " ", "~", "1"]) {
      expect(routeNormal(data, modeForKey)).toEqual({ kind: "swallow" });
    }
  });

  it("swallows multi-char printable runs without consulting the registry", () => {
    const lookup = vi.fn(modeForKey);

    expect(routeNormal("abc", lookup)).toEqual({ kind: "swallow" });
    expect(routeNormal("\u{1f600}", lookup)).toEqual({ kind: "swallow" });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("swallows bracketed-paste data wherever the marker sits", () => {
    for (const data of [
      "\x1b[200~hello\x1b[201~",
      "abc\x1b[200~x",
      "\x1b[200~i\x1b[201~",
    ]) {
      expect(routeNormal(data, modeForKey)).toEqual({ kind: "swallow" });
    }
  });

  it("swallows chunks mixing printables with control chars", () => {
    // The stock editor inserts a whole chunk once its first char is printable,
    // so a mixed chunk must never reach it.
    for (const data of ["a\x01", "i\r", "hi\x7f", "\x01a", "\r\rtext"]) {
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
      "\x01\x04",
    ]) {
      expect(routeNormal(data, modeForKey)).toEqual({ kind: "passthrough" });
    }
    expect(routeNormal("\x1b[3~", modeForKey)).toEqual({ kind: "passthrough" });
  });
});
