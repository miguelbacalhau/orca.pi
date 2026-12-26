import { describe, expect, it } from "vitest";
import {
  pastedCommand,
  pastedLine,
  pasteOf,
  routeNormal,
} from "../../../src/core/modal/router.ts";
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

describe("a paste", () => {
  it("is told from keys by its marker, and read without the markers", () => {
    expect(pasteOf("abc")).toBeUndefined();
    expect(pasteOf("\x1b[A")).toBeUndefined();
    expect(pasteOf("\x1b[200~a\nb\x1b[201~")).toBe("a\nb");
    expect(pasteOf("\x1b[200~\x1b[201~")).toBe("");
    expect(pasteOf("\x1b[200~cut off")).toBe("cut off");
  });

  it("is one line of typed text for a line mode", () => {
    expect(pastedLine("\r\n one\r\ntwo\rthree\nfour\tfive \n\n")).toBe(
      "  one two three four five   ",
    );
    // A line break that a terminal sent as the key ctrl+j.
    expect(pastedLine("a\x1b[106;5ub")).toBe("a b");
    expect(pastedLine("a\x00b\x07c\x7fd\x1b[31me\x1b[13;5uf\x9bg")).toBe(
      "abcdefg",
    );
    expect(pastedLine("héllo 海 \u{1f600}")).toBe("héllo 海 \u{1f600}");
    // A sequence goes with what it carries, and a line separator is a break.
    expect(pastedLine("echo \x1b]0;title\x07hi\x1b]8;;x\x1b\\!")).toBe(
      "echo hi!",
    );
    expect(pastedLine("a\u2028b\u2029c\u0085d")).toBe("a b c d");
    expect(pastedLine("\t")).toBe(" ");
    expect(pastedLine("echo hello\x1b(B\x1b[m\x1b=")).toBe("echo hello");
    expect(pastedLine("echo \x1b[38:2::255:0:0mred\x1b[0m")).toBe("echo red");
  });

  it("is a command only as one line that begins with `/`", () => {
    for (const text of ["/quit", "/obj start\n", "/a b\r\n"])
      expect(pastedCommand(text)).toBe(true);
    for (const text of [
      "quit",
      "\n/quit\n\n",
      "  // TODO",
      "/quit\n\n",
      "/usr/bin\n/usr/lib",
      "/quit\x1b[106;5unow",
      "/quit\u2028/abort",
      "/qu\u0085it",
      "",
      "\n",
    ])
      expect(pastedCommand(text)).toBe(false);
  });
});
