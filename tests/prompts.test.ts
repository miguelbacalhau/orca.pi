import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Orca never takes the input to ask (AGENTS.md, Words on screen, rule 7).
 * Read from the sources: who may use the questions of `core/modal`, and who
 * may call Pi's own dialogs.
 */

const SRC = path.resolve(import.meta.dirname, "../src");

/** A hub relays what a hosted session's Pi asks: the one user of the modal questions. */
const RELAY = "workflows/orca/objective-visits.ts";
/** The git mode's `a` keeps its box for a branch name. */
const GIT_ADD = "modes/git/mode.ts";

const sources = fs
  .readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts"))
  .map((file) => file.split(path.sep).join("/"))
  .map((file) => ({
    file,
    text: fs.readFileSync(path.join(SRC, file), "utf8"),
  }));

/** The names `text` imports from `core/modal`'s `api.ts`, whatever they are called there. */
function fromModal(text: string): string[] {
  return [
    ...text.matchAll(
      /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*"[^"]*core\/modal\/api\.ts"/g,
    ),
    ...text.matchAll(
      /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*"\.\.\/modal\/api\.ts"/g,
    ),
  ].flatMap(([, names = ""]) =>
    names
      .split(",")
      .map((name) =>
        name
          .trim()
          .replace(/^type\s+/, "")
          .split(/\s+as\s+/)[0]
          ?.trim(),
      )
      .filter((name): name is string => !!name),
  );
}

describe("a question that takes the input", () => {
  it("is asked through core/modal by the relay alone", () => {
    const asking = sources
      .filter(({ file }) => !file.startsWith("core/modal/"))
      .filter(({ text }) =>
        fromModal(text).some((name) =>
          ["pick", "confirm", "input"].includes(name),
        ),
      )
      .map(({ file }) => file);
    expect(asking).toEqual([RELAY]);
    // Nor by a namespace, which would hide the names.
    expect(
      sources
        .filter(({ file }) => !file.startsWith("core/modal/"))
        .filter(({ text }) =>
          /import\s+\*\s+as\s+\w+\s+from\s*"[^"]*modal\/api\.ts"/.test(text),
        )
        .map(({ file }) => file),
    ).toEqual([]);
  });

  it("is one of Pi's own dialogs only in core/modal, the relay and the git mode's a", () => {
    const calling = sources
      .filter(({ file }) => !file.startsWith("core/modal/"))
      .flatMap(({ file, text }) =>
        [
          ...text.matchAll(
            /\bui\s*\??\.\s*(select|confirm|input|editor)\s*\(/g,
          ),
        ].map(([, dialog]) => `${file}: ${dialog}`),
      );
    expect(calling).toEqual([
      `${GIT_ADD}: input`,
      `${RELAY}: input`,
      `${RELAY}: editor`,
    ]);
  });
});
