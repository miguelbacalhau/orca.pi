import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The key that opens a view opens it from every screen of every view
 * (`switchView` in `core/modal/editor.ts`), so no screen has one of those
 * letters for anything else: the editor takes it first, and the key would
 * be dead. Read from the sources, so that a key behind a condition is seen
 * too: every key a mode declares or asks for by its letter, and the keys
 * every screen scrolls by.
 */

const SRC = path.resolve(import.meta.dirname, "../../src");
const read = (file: string): string =>
  fs.readFileSync(path.join(SRC, file), "utf8");
const MODES = fs
  .readdirSync(path.join(SRC, "modes"), { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts"))
  .map((file) => `modes/${file.split(path.sep).join("/")}`);

/** The entry keys of the modes that draw a screen: the views. */
const views = new Map(
  MODES.filter((file) => read(file).includes("createScreenMode({")).flatMap(
    (file) =>
      [...read(file).matchAll(/entryKey: "(.)"/g)].map(
        ([, key = ""]) => [key, file] as const,
      ),
  ),
);

/** The single characters `text` has as keys: declared in a `keys: [...]`, or compared with what was pressed. */
function letters(text: string): string[] {
  const declared = [...text.matchAll(/\bkeys: \[([^\]{]*)\]/g)].flatMap(
    ([, list = ""]) =>
      [...list.matchAll(/"([^"]*)"/g)].map(([, key = ""]) => key),
  );
  const compared = [...text.matchAll(/\b(?:data|key) === "([^"]*)"/g)].map(
    ([, key = ""]) => key,
  );
  return [...declared, ...compared].filter((key) => key.length === 1);
}

describe("the keys that open a view", () => {
  it("are those of the five views", () => {
    expect([...views.keys()].sort()).toEqual(["a", "g", "h", "n", "o"]);
  });

  it("are no key of any screen of a mode", () => {
    const taken = MODES.flatMap((file) =>
      letters(read(file))
        .filter((key) => views.has(key))
        .map((key) => `${file}: ${key}`),
    );
    expect(taken).toEqual([]);
    // The reading finds the keys it is about: those that moved away.
    expect(letters(read("modes/obj/panel.ts"))).toEqual(
      expect.arrayContaining(["A", "i", "v", "X", "c"]),
    );
    expect(letters(read("modes/git/panel.ts"))).toEqual(
      expect.arrayContaining(["+", "b", "d", "X"]),
    );
    expect(letters(read("modes/health/mode.ts"))).toContain("r");
  });

  it("are no key that every screen scrolls by", () => {
    const scrolls = letters(read("core/modal/scroll.ts"));
    expect(scrolls).toEqual(expect.arrayContaining(["j", "k", "G"]));
    expect(scrolls.filter((key) => views.has(key))).toEqual([]);
  });
});
