import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findOnPath } from "../../../../src/core/subagents/harness/path.ts";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function bin(name: string, mode = 0o755): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-path-")),
  );
  directories.push(dir);
  fs.writeFileSync(path.join(dir, name), "#!/bin/sh\n", { mode });
  return dir;
}

describe.skipIf(process.platform === "win32")("findOnPath", () => {
  it("finds the first executable file of that name, and nothing that is not one", () => {
    const first = bin("tool");
    const second = bin("tool");
    const plain = bin("tool", 0o644);
    expect(
      findOnPath("tool", { PATH: [plain, "", first, second].join(":") }),
    ).toBe(path.join(first, "tool"));
    expect(findOnPath("tool", { PATH: plain })).toBeUndefined();
    expect(findOnPath("tool", {})).toBeUndefined();
  });

  it("answers with an absolute path for a relative PATH entry", () => {
    const dir = bin("tool");
    const relative = path.relative(process.cwd(), dir);
    expect(path.isAbsolute(relative)).toBe(false);
    expect(findOnPath("tool", { PATH: relative })).toBe(path.join(dir, "tool"));
  });
});
