import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(import.meta.dirname, "../../../src");

/** Every file under `src/`, relative to it. */
function sources(dir = SRC): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sources(full) : [full];
  });
}

/** `file:line: match` for every match of `pattern` under `src/`. */
function matches(pattern: RegExp): string[] {
  return sources().flatMap((file) =>
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line, index) =>
        [...line.matchAll(new RegExp(pattern, "g"))].map(
          (match) => `${path.relative(SRC, file)}:${index + 1}: ${match[0]}`,
        ),
      ),
  );
}

describe("names the objective workflow left behind", () => {
  it("names no objective verb under /orca or :orca", () => {
    expect(
      matches(
        /[/:]orca (new|open|plan|loop|run|stop|status|archive|list|retry|cancel)\b/,
      ),
    ).toEqual([]);
  });

  it("names no conversation tool by its orca_ name", () => {
    expect(
      matches(
        /\borca_(objective|decide|plan|loop|run|stop|research|investigate|context)\b/,
      ),
    ).toEqual([]);
  });

  it("names no verb or tool that /obj start and the discussion took over", () => {
    expect(
      matches(
        /[/:]obj (plan|loop|interview|sync|draft)\b|\bobj_loop\b|\bhub_build\b/,
      ),
    ).toEqual([]);
  });
});
