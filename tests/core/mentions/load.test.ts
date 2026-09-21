import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadMentions } from "../../../src/core/mentions/load.ts";

/** A 1×1 transparent PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "orca-mentions-"));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe("loadMentions", () => {
  it("wraps a text file in pi's CLI <file> block", async () => {
    await writeFile(join(cwd, "a.ts"), "one\ntwo\n");

    const loaded = await loadMentions(["a.ts"], cwd);

    expect(loaded.text).toBe(
      `<file name="${join(cwd, "a.ts")}">\none\ntwo\n\n</file>\n`,
    );
    expect(loaded.files).toEqual([
      { path: "a.ts", kind: "text", lines: 2, truncated: false },
    ]);
    expect(loaded.images).toEqual([]);
    expect(loaded.skipped).toEqual([]);
  });

  it("ends a truncated file with a line naming `read` for the rest", async () => {
    const lines = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`);
    await writeFile(join(cwd, "long.txt"), lines.join("\n"));

    const loaded = await loadMentions(["long.txt"], cwd);

    expect(loaded.files).toEqual([
      { path: "long.txt", kind: "text", lines: 2000, truncated: true },
    ]);
    expect(loaded.text).toContain("line 2000\n[Truncated: showing the first");
    expect(loaded.text).toContain(
      "[Truncated: showing the first 2000 lines of 2500. Use the read tool with offset=2001 for the rest.]\n</file>",
    );
    expect(loaded.text).not.toContain("line 2001");
  });

  it("truncates a file larger than it reads, without a total", async () => {
    await writeFile(join(cwd, "huge.txt"), `${"x".repeat(99)}\n`.repeat(5000));

    const loaded = await loadMentions(["huge.txt"], cwd);

    expect(loaded.files[0]).toMatchObject({ kind: "text", truncated: true });
    expect(loaded.text).toMatch(
      /\[Truncated: showing the first \d+ lines\. Use the read tool/,
    );
  });

  it("lists a directory one level deep, directories suffixed", async () => {
    await mkdir(join(cwd, "src", "deep"), { recursive: true });
    await writeFile(join(cwd, "src", "b.ts"), "");
    await writeFile(join(cwd, "src", "deep", "hidden.ts"), "");

    const loaded = await loadMentions(["src/"], cwd);

    expect(loaded.text).toBe(
      `<file name="${join(cwd, "src")}">\nb.ts\ndeep/\n</file>\n`,
    );
    expect(loaded.files).toEqual([
      { path: "src/", kind: "directory", lines: 2, truncated: false },
    ]);
  });

  it("loads an image as a block plus an empty reference", async () => {
    await writeFile(join(cwd, "shot.png"), PNG);

    const loaded = await loadMentions(["shot.png"], cwd);

    expect(loaded.images).toHaveLength(1);
    expect(loaded.images[0]).toMatchObject({
      type: "image",
      mimeType: "image/png",
    });
    expect(loaded.text).toBe(`<file name="${join(cwd, "shot.png")}"></file>\n`);
    expect(loaded.files).toEqual([
      { path: "shot.png", kind: "image", lines: 0, truncated: false },
    ]);
  });

  it("drops a mention that names nothing, silently", async () => {
    const loaded = await loadMentions(["someone", "types/node"], cwd);

    expect(loaded).toEqual({ text: "", images: [], files: [], skipped: [] });
  });

  it("reports a binary file as skipped", async () => {
    await writeFile(join(cwd, "blob.bin"), Buffer.from([1, 2, 0, 3]));

    const loaded = await loadMentions(["blob.bin"], cwd);

    expect(loaded.text).toBe("");
    expect(loaded.files).toEqual([]);
    expect(loaded.skipped).toEqual(["blob.bin"]);
  });

  it("loads a path outside cwd, and one a sentence punctuated", async () => {
    await mkdir(join(cwd, "inner"));
    await writeFile(join(cwd, "out.md"), "outside");

    const loaded = await loadMentions(
      ["../out.md", "../out.md."],
      join(cwd, "inner"),
    );

    // Both spellings are the one file, loaded once.
    expect(loaded.files).toEqual([
      { path: "../out.md", kind: "text", lines: 1, truncated: false },
    ]);
    expect(loaded.text).toBe(
      `<file name="${join(cwd, "out.md")}">\noutside\n</file>\n`,
    );
  });
});
